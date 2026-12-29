import { lstat, open, readdir, readlink, rm } from "node:fs/promises";
import path from "node:path";
import { run } from "../shared/proc.ts";
import type { BaseInfo, RunRequest, ToLaptop } from "../shared/protocol.ts";
import { hasBase, keptMounts } from "./base.ts";
import { changesOf, type Looked } from "./changes.ts";
import type { ProjectDirs } from "./dirs.ts";
import { type Enter, makeScratch } from "./enter.ts";
import { type Running, startCommand } from "./exec.ts";
import { type Layer, openLayer, untouched } from "./layer.ts";
import type { Store } from "./store.ts";
import { ensureSetup, languages, toolEnv } from "./tools.ts";

type Send = (msg: ToLaptop, body?: Uint8Array) => Promise<void>;
/** What the laptop has already: whole files, and the first part of one. */
export type Known = { skip: Set<string>; part?: { path: string; at: number } };
/** A command that has ended. Its folder is still there, for what is to come back. */
export type Ran = {
  ended: { code: number; signal: string | null; ms: number };
  sendFiles(known: Known, send: Send): Promise<void>;
  /** How another command gets into the same folder. */
  enter: Omit<Enter, "argv">;
};
export class InstallError extends Error {}

/** Small, because a frame that a breaking connection cuts off has to be sent again from its start. */
const FILE_PART = 256 * 1024;

/** One run in its folder `dir`, up to the command's end. `onStart` hands over each process as it starts, so the caller can pass
 * on stdin and signals. */
export async function runRequest(
  dir: string,
  p: ProjectDirs,
  store: Store,
  base: BaseInfo | null,
  req: RunRequest,
  body: Uint8Array,
  send: Send,
  onStart: (r: Running, isCommand: boolean) => void,
  /** Aborted when nobody wants it any more. */
  gone: AbortSignal,
  cgroup: string | null,
): Promise<Ran> {
  const folders = [req.folder, ...req.withs];
  let from = 0;
  for (const f of folders) {
    await store.add({ bytes: body.subarray(from, from + f.packBytes), shallow: f.shallow, whole: f.whole }, f.commit);
    from += f.packBytes;
  }
  const [layer, ...others] = await Promise.all(
    folders.map((f, i) => openLayer(p, store, f, i === 0 ? base : null, path.join(dir, `folder-${i}`))),
  );
  const log = (line: string) => void send({ t: "log", line });
  await ensureSetup(p, req.setup, log, gone);
  const tools = await toolEnv(req.tools, log);
  const scratch = path.join(dir, "scratch");
  await makeScratch(scratch);
  const home = `/w/${p.name}`;
  // A folder sent along from inside the project belongs inside it, wherever the project is seen. The outer ones first.
  const placed = others.map((o, i) => ({ from: o.root, laptop: req.withs[i]!.laptopPath }));
  placed.sort((a, b) => a.laptop.length - b.laptop.length);
  const inProject = `${req.folder.laptopPath}/`;
  const at = (laptop: string) =>
    laptop.startsWith(inProject) ? path.join(home, laptop.slice(inProject.length)) : laptop;
  const enter: Omit<Enter, "argv"> = {
    root: layer!.root,
    name: p.name,
    cwd: req.cwd,
    scratch,
    // (one that was damaged is gone by now: its folders would come up empty, and stay in the way of the new one's)
    kept: base && req.spec && (await hasBase(p, base.id)) ? await keptMounts(p, base.id, req.spec) : [],
    mounts: [
      ...placed.map((o): [string, string] => [o.from, at(o.laptop)]),
      ...(req.folder.laptopPath === home ? [] : [[home, req.folder.laptopPath] as [string, string]]),
    ],
    env: { ...tools, ...(await languages(req.env)) },
    cgroup,
  };

  const sent = [layer!, ...others].map(
    (l, i): Place => ({ laptop: folders[i]!.laptopPath, here: l.root, layer: { ...l, isProject: i === 0 } }),
  );
  // The innermost folder that holds a path is the one it is about.
  const places = [
    ...sent.sort((a, b) => b.laptop.length - a.laptop.length),
    { laptop: "/tmp", here: path.join(scratch, "tmp") },
  ];
  await makeKnown(req.known, places);

  if (req.spec?.install && layer!.base?.depsKey !== req.depsKey) {
    const line = layer!.base
      ? "the project's packages have changed, so heatpipe installs them first"
      : "the machine doesn't have this project's packages yet, so heatpipe installs them first";
    await send({ t: "log", line });
    let output = "";
    const install = startCommand({ ...enter, cwd: "", argv: ["bash", "-c", req.spec.install] }, async (_, bytes) => {
      output = (output + Buffer.from(bytes).toString()).slice(-20_000);
    });
    install.stdinEnd();
    onStart(install, false);
    const { code } = await install.done;
    if (code !== 0)
      throw new InstallError(
        `the install failed (exit ${code}):\n${output.trimEnd().split("\n").slice(-40).join("\n")}`,
      );
  }

  await send({ t: "started", ms: layer!.ms });
  const { argv, cpus, tty } = req;
  const here = path.join(req.folder.laptopPath, req.cwd); // (what a person expects to see in a shell)
  const ended = await runIn({ ...enter, argv, cpus, tty, at: tty ? here : undefined }, send, onStart);
  const same = new Map<Place, Promise<Set<string>>>();
  const packages = (req.spec?.packages ?? []).map((g) => new Bun.Glob(g));
  const kept = (req.spec?.kept ?? []).filter((k) => !/^[~/]/.test(k)).map((k) => path.normalize(k).replace(/\/+$/, ""));
  let looked: Promise<Looked[]> | null = null; // (a laptop that lost its connection asks again)
  const look = (): Promise<Looked[]> => {
    looked ??= Promise.all(
      sent.map((place) => {
        const { isProject } = place.layer!;
        return changesOf(place.layer!, place.laptop, {
          brings: isProject ? req.changes!.brings : [],
          skip: (file) =>
            isProject &&
            file.split("/").some((_, i, all) => {
              const part = all.slice(0, i + 1).join("/");
              return kept.includes(part) || packages.some((g) => g.match(part));
            }),
          asked: req.out,
        });
      }),
    );
    return looked;
  };
  return {
    ended,
    enter: { ...enter, at: here },
    async sendFiles(known, send) {
      for (const file of req.out) await sendBack(file, places, same, packages, known, send);
      if (!req.changes) return;
      const all = await look();
      const files = all.flatMap((l) => l.files);
      const left = all.flatMap((l) => l.left);
      const bytes = all.reduce((n, l) => n + l.bytes, 0);
      const isTooMuch = bytes > req.changes.maxBytes;
      if (isTooMuch)
        left.push({
          path: all.map((l) => l.largest).toSorted((a, b) => b.size - a.size)[0]!.path,
          why: "too large",
          bytes,
        });
      await send({ t: "changes", changes: { deleted: all.flatMap((l) => l.deleted), left } });
      if (!isTooMuch) for (const file of files) await sendBack(file, places, same, packages, known, send);
    },
  };
}

/** One command in a folder that is ready, from its start to its end. */
export async function runIn(
  e: Enter,
  send: Send,
  onStart: (r: Running, isCommand: boolean) => void,
): Promise<Ran["ended"]> {
  const start = performance.now();
  const mark = path.join(e.scratch, "entered");
  await rm(mark, { force: true });
  const command = startCommand(e, (stream, b) => send({ t: "out", stream }, b));
  onStart(command, true);
  const { code, signal } = await command.done;
  if (!(await Bun.file(mark).exists()))
    throw new Error("heatpipe couldn't prepare the run, so the command wasn't started (see above for the reason)");
  return { code, signal, ms: performance.now() - start };
}

type Place = { laptop: string; here: string; layer?: Layer & { isProject: boolean } };

const placeOf = (places: Place[], file: string) =>
  places.find((p) => file === p.laptop || file.startsWith(`${p.laptop}/`));

/** Folders that git doesn't carry, since they are empty or ignored. A command that writes into one doesn't make it. */
async function makeKnown(known: string[], places: Place[]): Promise<void> {
  const dirs = known.flatMap((dir) => {
    const p = placeOf(places, dir);
    return p && dir !== p.laptop ? [path.join(p.here, dir.slice(p.laptop.length + 1))] : [];
  });
  if (dirs.length === 0) return;
  const as = ["setpriv", "--reuid", "hp", "--regid", "hp", "--init-groups", "--"];
  await run([...as, "mkdir", "-p", "--", ...dirs], { allowFail: true }); // (the command says it better)
}

/** Sends a file or everything in a folder, but for what the command left as it was sent: the laptop has that, perhaps newer. */
async function sendBack(
  file: string,
  places: Place[],
  same: Map<Place, Promise<Set<string>>>,
  /** Skipped inside a folder: the base or an install put them there, not the command. Asked for by name they do come. */
  packages: Bun.Glob[],
  known: Known,
  send: Send,
): Promise<void> {
  if (known.skip.has(file)) return;
  const place = placeOf(places, file);
  const missing = () => send({ t: "file", path: file, kind: "missing", mode: 0 });
  if (!place) return missing();
  if (path.basename(file) === ".git") return; // (a stand-in for the laptop's own)
  const rel = file.slice(place.laptop.length + 1);
  const here = path.join(place.here, rel);
  const s = await lstat(here).catch(() => null);
  if (place.layer && s && !s.isDirectory()) {
    if (!same.has(place)) same.set(place, untouched(place.layer));
    if ((await same.get(place)!).has(rel)) return;
  }
  if (!s) return missing();
  if (s.isDirectory()) {
    for (const name of (await readdir(here)).sort()) {
      if (place.layer?.isProject && packages.some((g) => g.match(path.join(rel, name)))) continue;
      await sendBack(path.join(file, name), places, same, packages, known, send);
    }
  } else if (s.isSymbolicLink()) {
    await send({ t: "file", path: file, kind: "link", mode: 0 }, Buffer.from(await readlink(here)));
  } else if (s.isFile()) {
    const mode = s.mode & 0o777;
    const handle = await open(here);
    try {
      for (let at = known.part?.path === file ? known.part.at : 0; ; ) {
        const part = Buffer.allocUnsafe(Math.min(FILE_PART, Math.max(s.size - at, 0)));
        const { bytesRead } = await handle.read(part, 0, part.length, at);
        at += bytesRead;
        const more = at < s.size && bytesRead > 0;
        await send({ t: "file", path: file, kind: "file", mode, more }, part.subarray(0, bytesRead));
        if (!more) break;
      }
    } finally {
      await handle.close();
    }
  }
}
