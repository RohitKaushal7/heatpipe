import { chown, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { baseId } from "../shared/base-id.ts";
import { depsKey } from "../shared/deps.ts";
import { type GitCtx, git, gitList } from "../shared/git.ts";
import { ProcError, run } from "../shared/proc.ts";
import type { BaseInfo, BaseRequest, BaseSpec } from "../shared/protocol.ts";
import { HOME, type ProjectDirs } from "./dirs.ts";
import { HP, makeScratch, QUIET } from "./enter.ts";
import { type Running, startCommand } from "./exec.ts";
import { applyTree, fingerprint, makeRepoView, type Store } from "./store.ts";
import { ensureSetup, toolEnv } from "./tools.ts";

/** The archive didn't come, or isn't the tree the laptop has: it can still send the files itself. */
export class ArchiveError extends Error {}

const KEEP = 3;

export async function currentBase(p: ProjectDirs): Promise<BaseInfo | null> {
  return readInfo(path.join(p.dir, "bases", "current.json"));
}
/** What is said of a base. One that can't be read, as after a power cut, is none: then a new one is built. */
async function readInfo(file: string): Promise<BaseInfo | null> {
  const info = await Bun.file(file)
    .json()
    .catch(() => null);
  return typeof info?.id === "string" && typeof info.tree === "string" ? info : null;
}
/** Has these on the disk for good. A name says that what is under it is whole, so it may only be given after this. */
const settleOnDisk = (...files: string[]) => run(["sync", ...files]);

/** The base of every project on this machine, by its key. */
export async function currentBases(): Promise<Record<string, string>> {
  const projects = path.join(HOME, "projects");
  const found = await Promise.all(
    (await readdir(projects).catch(() => [])).map(async (key) => {
      const base = key.startsWith(".") ? null : await currentBase({ key, name: key, dir: path.join(projects, key) });
      return base ? [[key, base.id] as const] : [];
    }),
  );
  return Object.fromEntries(found.flat());
}

/** Where a base is mounted, read-only. Mounted once, for every run on this machine. */
export async function mountBase(p: ProjectDirs, id: string): Promise<string> {
  const at = path.join("/run/heatpipe/bases", p.key, id);
  await mkdir(at, { recursive: true });
  const file = path.join(p.dir, "bases", `${id}.sqfs`);
  const mount = 'mountpoint -q "$1" || mount -o loop,ro -t squashfs "$0" "$1"';
  await run(["flock", "/run/heatpipe/bases", "sh", "-c", mount, file, at]);
  return at;
}

export const savedIndex = (p: ProjectDirs, id: string) => path.join(p.dir, "bases", `${id}.index`);

/** Its name there, by its path, never by its place in the list: someone may add a folder at the top. */
const keptName = (to: string) => `${to.replace(/[^\w.-]+/g, "-").slice(-40)}-${Bun.hash(to).toString(16).slice(0, 8)}`;

/** A base's kept folders, as the runs on this machine share them: what the warm-up left is packed beside the base and never
 * changes, and what runs write lies over it in a folder of its own. So it is known what came from main, and only that is ever
 * carried to another machine. */
async function mountKept(p: ProjectDirs, id: string): Promise<string> {
  const at = path.join("/run/heatpipe/kept", p.key, id);
  const [packed, all] = [path.join(at, "packed"), path.join(at, "all")];
  const own = path.join(p.dir, "kept-runs", id);
  await mkdir(path.join(own, "upper"), { recursive: true });
  for (const d of [path.join(own, "work"), packed, all, "/run/heatpipe/bases"]) await mkdir(d, { recursive: true });
  const file = path.join(p.dir, "bases", `${id}.kept.sqfs`);
  const mount =
    'mountpoint -q "$2" && exit; { [ ! -f "$0" ] || mountpoint -q "$1" || mount -o loop,ro -t squashfs "$0" "$1"; } && ' +
    'mount -t overlay overlay -o "lowerdir=$1,upperdir=$3/upper,workdir=$3/work" "$2"';
  await run(["flock", "/run/heatpipe/bases", "sh", "-c", mount, file, packed, all, own]);
  return all;
}

/** Kept folders as mounts, and where a run finds each. `building`: the plain folder that the warm-up fills. */
export async function keptMounts(
  p: ProjectDirs,
  id: string,
  spec: BaseSpec,
  o: { building?: boolean } = {},
): Promise<[string, string][]> {
  if (spec.kept.length === 0) return [];
  const from = o.building ? path.join(p.dir, "kept", id) : await mountKept(p, id);
  const mounts = spec.kept.map((to): [string, string] => [
    path.join(from, keptName(to)),
    to.startsWith("~/") ? path.resolve("/home/hp", `./${to.slice(2)}`) : path.resolve("/w", p.name, to),
  ]);
  for (const [folder] of mounts) {
    if (await mkdir(folder, { recursive: true })) await chown(folder, HP, HP);
  }
  return mounts;
}

const turns = new Map<string, Promise<unknown>>();
/** Builds one, unless it is there. Of a project one at a time: who asks while another is at it waits, and mostly finds that
 * theirs is the same. */
export async function buildBase(...args: Parameters<typeof build>): Promise<BaseInfo> {
  const [p, , , , log] = args;
  const before = turns.get(p.key);
  if (before) log("a base of this project is already being built, so this waits for it");
  const mine = (async () => {
    await before?.catch(() => {});
    return build(...args);
  })();
  turns.set(p.key, mine);
  return mine.finally(() => {
    if (turns.get(p.key) === mine) turns.delete(p.key);
  });
}

async function build(
  p: ProjectDirs,
  store: Store,
  req: BaseRequest,
  body: Uint8Array,
  log: (line: string) => void,
  onStart: (r: Running) => void,
  gone: AbortSignal,
): Promise<BaseInfo> {
  const work = path.join(p.dir, `building-${crypto.randomUUID().slice(0, 8)}`);
  const root = path.join(work, "root");
  const ctx: GitCtx = { gitDir: store.gitDir, workTree: root, index: path.join(work, "index"), machine: true };
  const pack = { bytes: body, shallow: [req.commit], whole: [] };
  await mkdir(root, { recursive: true });
  try {
    if (req.source.kind === "archive") {
      await fetchArchive(req.source.url, root);
      // -f: the archive holds only tracked files, some of which .gitignore may match.
      await git(ctx, ["add", "-A", "-f", "."]);
      const got = await git(ctx, ["write-tree"]);
      if (got !== req.tree) throw new ArchiveError(`the archive's files (${got}) aren't the commit's (${req.tree})`);
      await store.add(pack, req.commit);
    } else {
      await store.add(pack, req.commit);
      await applyTree(ctx, null, req.tree);
    }

    const deps = await depsKey(ctx, req.tree, req.spec.deps, req.tools);
    const id = baseId(req.commit, req.tree, deps, req.spec, req.setup);
    const bases = path.join(p.dir, "bases");
    const put = async (file: string, info: BaseInfo) => {
      await writeFile(`${work}/info`, JSON.stringify(info));
      await settleOnDisk(`${work}/info`);
      await rename(`${work}/info`, file);
    };
    const packed = path.join(bases, `${id}.sqfs`);
    const said = path.join(bases, `${id}.json`);
    if (!(await readInfo(said))) {
      await prepare(p, store, ctx, req, id, work, log, onStart, gone);
      await mkdir(bases, { recursive: true });
      const pack = async (from: string, to: string) => {
        const how = ["-comp", "lz4", "-noappend", "-no-progress", "-quiet"];
        await run([...(req.quiet ? QUIET : []), "mksquashfs", from, `${work}/packed`, ...how]);
        await settleOnDisk(`${work}/packed`);
        await rename(`${work}/packed`, to);
      };
      const kept = path.join(p.dir, "kept", id);
      if (req.spec.kept.length > 0) await pack(kept, path.join(bases, `${id}.kept.sqfs`));
      await rm(kept, { recursive: true, force: true });
      await pack(root, packed);
      // Runs start from this index. Taken from the mounted files, so git finds nothing to read again.
      const at = await mountBase(p, id);
      await git({ ...ctx, workTree: at }, ["update-index", "-q", "--refresh"]);
      await settleOnDisk(ctx.index!);
      await rename(ctx.index!, savedIndex(p, id));
      const bytes = (await stat(packed)).size;
      await put(said, { id, commit: req.commit, tree: req.tree, depsKey: deps, bytes });
    }
    const info = (await readInfo(said))!;
    await put(path.join(bases, "current.json"), info);
    await dropOld(p, id);
    return info;
  } catch (e) {
    await rm(path.join(p.dir, "kept"), { recursive: true, force: true }); // (only what is being built is in there)
    throw e;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function fetchArchive(url: string, root: string): Promise<void> {
  const get =
    'set -o pipefail; curl -fsSL --retry 2 --connect-timeout 10 --max-time 600 "$0" | tar -xz --strip-components=1 --no-same-owner -C "$1"';
  await run(["bash", "-c", get, url, root]).catch((e) => {
    throw new ArchiveError(`the archive didn't arrive: ${e instanceof ProcError ? e.stderr.trim() : e}`);
  });
}

/** Installs and warms up, then leaves only what a base may hold: the tracked files as they were, and the named packages. */
async function prepare(
  p: ProjectDirs,
  store: Store,
  ctx: GitCtx,
  req: BaseRequest,
  id: string,
  work: string,
  log: (line: string) => void,
  onStart: (r: Running) => void,
  gone: AbortSignal,
): Promise<void> {
  const root = ctx.workTree!;
  const { commit } = req;
  await makeRepoView(store, ctx, {
    head: commit,
    branch: "main",
    mergeBase: commit,
    mainName: "main",
    shallow: [commit],
  });
  await run(["chown", "-R", "hp:hp", root]);
  await makeScratch(path.join(work, "scratch"));
  await rm(path.join(p.dir, "kept", id), { recursive: true, force: true });
  await ensureSetup(p, req.setup, log, gone);
  const env = await toolEnv(req.tools, log);
  const kept = await keptMounts(p, id, req.spec, { building: true });
  for (const [what, command] of [["install", req.spec.install] as const, ["warm-up", req.spec.warm] as const]) {
    if (!command) continue;
    log(`${what}: ${command}`);
    const lines = lineByLine(log);
    const running = startCommand(
      {
        root,
        name: p.name,
        cwd: "",
        scratch: path.join(work, "scratch"),
        ...{ kept, mounts: [], env },
        argv: ["bash", "-c", command],
        quiet: req.quiet,
      },
      async (_, bytes) => lines.push(bytes),
    );
    running.stdinEnd();
    onStart(running);
    const { code } = await running.done;
    if (code !== 0) throw new Error(`the ${what} failed (exit ${code}):\n${lines.last().join("\n")}`);
  }

  await rm(path.join(root, ".git"), { recursive: true, force: true });
  const packages = req.spec.packages.map((g) => new Bun.Glob(g));
  const strays = await gitList(ctx, ["ls-files", "-o", "--exclude-standard", "--directory", "-z"]);
  const ignored = await gitList(ctx, ["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"]);
  const named = strays.find((f) => packages.some((g) => g.match(f.replace(/\/$/, ""))));
  if (named)
    throw new Error(`git doesn't ignore ${named}, so it can't be one of the project's packages. Add it to .gitignore.`);
  for (const f of strays) await rm(path.join(root, f), { recursive: true, force: true });
  for (const f of ignored) await prune(root, f.replace(/\/$/, ""), packages);
  await git(ctx, ["read-tree", "--reset", "-u", req.tree]);
  await git(ctx, ["checkout-index", "-a", "-f", "-q"]);
  const got = await fingerprint(ctx);
  if (got !== req.tree) throw new Error(`the packed files (${got}) aren't the commit's (${req.tree})`);
  await run(["chown", "-R", "hp:hp", root]);
}

/** Passes output on a line at a time, and remembers the last ones. */
function lineByLine(log: (line: string) => void) {
  const kept: string[] = [];
  const decoder = new TextDecoder();
  let rest = "";
  return {
    push(bytes: Uint8Array) {
      const parts = (rest + decoder.decode(bytes, { stream: true })).split("\n");
      rest = parts.pop()!;
      for (const line of parts) {
        log(line);
        kept.push(line);
        if (kept.length > 40) kept.shift();
      }
    },
    last: () => (rest ? [...kept, rest] : kept),
  };
}

/** Deletes what git ignores, but for the named packages, also when they sit inside an ignored folder. */
async function prune(root: string, file: string, packages: Bun.Glob[]): Promise<void> {
  if (packages.some((g) => g.match(file))) return;
  const full = path.join(root, file);
  const children = await readdir(full).catch(() => null);
  let holds = false;
  if (children) {
    for (const g of packages) {
      const inside = g.scan({ cwd: root, onlyFiles: false, dot: true });
      for await (const hit of inside) if (hit.startsWith(`${file}/`)) holds = true;
    }
  }
  if (!holds) return rm(full, { recursive: true, force: true });
  for (const c of children!) await prune(root, path.join(file, c), packages);
}

/** A base still under a run stays readable to it: the files go when the last run lets go. */
async function dropOld(p: ProjectDirs, current: string): Promise<void> {
  const bases = path.join(p.dir, "bases");
  const ids = (await readdir(bases))
    .filter((f) => f.endsWith(".json") && f !== "current.json")
    .map((f) => f.slice(0, -5));
  const aged = await Promise.all(ids.map(async (id) => ({ id, at: (await stat(`${bases}/${id}.json`)).mtimeMs })));
  const old = aged.filter((b) => b.id !== current).sort((a, b) => b.at - a.at);
  for (const { id } of old.slice(KEEP - 1)) await dropFiles(p, id);
}
async function dropFiles(p: ProjectDirs, id: string): Promise<void> {
  const at = path.join("/run/heatpipe/bases", p.key, id);
  const kept = path.join("/run/heatpipe/kept", p.key, id);
  for (const m of [path.join(kept, "all"), path.join(kept, "packed"), at])
    await run(["umount", "-l", m], { allowFail: true });
  // --one-file-system: should one of them still be mounted, what it shows isn't to be deleted.
  await run(["rm", "-rf", "--one-file-system", at, kept]);
  const bases = path.join(p.dir, "bases");
  for (const ext of ["json", "index", "sqfs", "kept.sqfs"]) await rm(`${bases}/${id}.${ext}`, { force: true });
  await run(["rm", "-rf", "--one-file-system", path.join(p.dir, "kept-runs", id)]);
}
export const hasBase = async (p: ProjectDirs, id: string): Promise<boolean> =>
  (await readInfo(path.join(p.dir, "bases", `${id}.json`))) !== null;
/** One that can't be used any more. The project has none then, until a new one is built. `isMounted`: it is only what is said of it that is
 * damaged, and runs may be using it. What they write lies over it, so that stays too. */
export async function dropBase(p: ProjectDirs, id: string, o: { isMounted: boolean }): Promise<void> {
  const bases = path.join(p.dir, "bases");
  if ((await currentBase(p))?.id === id) await rm(path.join(bases, "current.json"), { force: true });
  if (!o.isMounted) return dropFiles(p, id);
  for (const ext of ["json", "index"]) await rm(`${bases}/${id}.${ext}`, { force: true });
}
/** Whether git can read what it knows of a base's files. */
export const hasIndex = (p: ProjectDirs, id: string): Promise<boolean> =>
  git({ gitDir: path.join(p.dir, "store.git"), index: savedIndex(p, id) }, ["ls-files", "-z"]).then(
    (files) => files !== "", // (git takes a file that isn't there for an empty one)
    () => false,
  );
/** Mounts all there is of a base, so that what is damaged of it shows before anything goes by it. */
export async function mountAll(p: ProjectDirs, id: string): Promise<void> {
  await mountBase(p, id);
  if (await Bun.file(path.join(p.dir, "bases", `${id}.kept.sqfs`)).exists()) await mountKept(p, id);
}
