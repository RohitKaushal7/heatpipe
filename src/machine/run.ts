import { lstat, open, readdir, readlink } from "node:fs/promises";
import path from "node:path";
import type { BaseInfo, RunRequest, ToLaptop } from "../shared/protocol.ts";
import { keptMounts } from "./base.ts";
import type { ProjectDirs } from "./dirs.ts";
import { type Enter, makeScratch } from "./enter.ts";
import { type Running, startCommand } from "./exec.ts";
import { dropRunDir, makeRunDir, openLayer } from "./layer.ts";
import type { Store } from "./store.ts";

type Send = (msg: ToLaptop, body?: Uint8Array) => Promise<void>;
export class InstallError extends Error {}

const FILE_PART = 8 * 1024 * 1024;

/** One run from start to end. `onStart` hands over each process as it starts, so the caller can pass on stdin and signals. */
export async function runRequest(
  p: ProjectDirs,
  store: Store,
  base: BaseInfo | null,
  req: RunRequest,
  body: Uint8Array,
  send: Send,
  onStart: (r: Running, command: boolean) => void,
): Promise<void> {
  const dir = await makeRunDir();
  try {
    const folders = [req.folder, ...req.withs];
    let at = 0;
    for (const f of folders) {
      await store.add({ bytes: body.subarray(at, at + f.packBytes), shallow: f.shallow }, f.commit);
      at += f.packBytes;
    }
    const [layer, ...others] = await Promise.all(
      folders.map((f, i) => openLayer(p, store, f, i === 0 ? base : null, path.join(dir, `folder-${i}`))),
    );
    const scratch = path.join(dir, "scratch");
    await makeScratch(scratch);
    const home = `/w/${p.name}`;
    const enter: Omit<Enter, "argv"> = {
      root: layer!.root,
      name: p.name,
      cwd: req.cwd,
      scratch,
      mounts: [
        ...(base && req.spec ? await keptMounts(p, base.id, req.spec) : []),
        ...others.map((o, i): [string, string] => [o.root, req.withs[i]!.laptopPath]),
        ...(req.folder.laptopPath === home ? [] : [[home, req.folder.laptopPath] as [string, string]]),
      ],
      env: req.env,
    };

    if (req.spec?.install && base?.depsKey !== req.depsKey) {
      await send({ t: "log", line: "the packages differ from the base's, so they are installed first" });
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
    const start = performance.now();
    const command = startCommand({ ...enter, cpus: req.cpus, argv: req.argv }, (stream, b) =>
      send({ t: "out", stream }, b),
    );
    onStart(command, true);
    const { code, signal } = await command.done;
    const ms = performance.now() - start;
    const places: [laptop: string, here: string][] = [
      [req.folder.laptopPath, layer!.root],
      ...others.map((o, i): [string, string] => [req.withs[i]!.laptopPath, o.root]),
      ["/tmp", path.join(scratch, "tmp")],
    ];
    for (const file of req.out) await sendBack(file, places, send);
    await send({ t: "exit", code, signal, ms });
  } finally {
    await dropRunDir(dir);
  }
}

async function sendBack(file: string, places: [string, string][], send: Send): Promise<void> {
  const place = places.find(([laptop]) => file === laptop || file.startsWith(`${laptop}/`));
  const missing = () => send({ t: "file", path: file, kind: "missing", mode: 0 });
  if (!place) return missing();
  const here = path.join(place[1], file.slice(place[0].length));
  const s = await lstat(here).catch(() => null);
  if (!s) return missing();
  if (s.isDirectory()) {
    for (const name of (await readdir(here)).sort()) await sendBack(path.join(file, name), places, send);
  } else if (s.isSymbolicLink()) {
    await send({ t: "file", path: file, kind: "link", mode: 0 }, Buffer.from(await readlink(here)));
  } else if (s.isFile()) {
    const mode = s.mode & 0o777;
    const handle = await open(here);
    try {
      for (let at = 0; ; ) {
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
