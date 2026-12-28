import { chown, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { depsKey } from "../shared/deps.ts";
import { type GitCtx, git, gitList } from "../shared/git.ts";
import { ProcError, run } from "../shared/proc.ts";
import type { BaseInfo, BaseRequest, BaseSpec } from "../shared/protocol.ts";
import type { ProjectDirs } from "./dirs.ts";
import { enterCommand, HP, makeScratch } from "./enter.ts";
import { applyTree, fingerprint, makeRepoView, type Store } from "./store.ts";

/** The archive didn't come, or isn't the tree the laptop has: it can still send the files itself. */
export class ArchiveError extends Error {}

const KEEP = 3;

export async function currentBase(p: ProjectDirs): Promise<BaseInfo | null> {
  const file = Bun.file(path.join(p.dir, "bases", "current.json"));
  return (await file.exists()) ? await file.json() : null;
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

/** Kept folders as mounts: this base's copy on the machine, and where a run finds it. */
export async function keptMounts(p: ProjectDirs, id: string, spec: BaseSpec): Promise<[string, string][]> {
  const mounts = spec.kept.map((to, i): [string, string] => [
    path.join(p.dir, "kept", id, `${i}`),
    to.startsWith("~/") ? path.join("/home/hp", to.slice(2)) : path.resolve("/w", p.name, to),
  ]);
  for (const [from] of mounts) {
    if (await mkdir(from, { recursive: true })) await chown(from, HP, HP);
  }
  return mounts;
}

export async function buildBase(
  p: ProjectDirs,
  store: Store,
  req: BaseRequest,
  body: Uint8Array,
  log: (line: string) => void,
): Promise<BaseInfo> {
  const work = path.join(p.dir, `building-${crypto.randomUUID().slice(0, 8)}`);
  const root = path.join(work, "root");
  const ctx: GitCtx = { gitDir: store.gitDir, workTree: root, index: path.join(work, "index"), machine: true };
  const pack = { bytes: body, shallow: [req.commit] };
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

    const deps = await depsKey(ctx, req.tree, req.spec.deps);
    const id = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([req.commit, req.tree, deps, req.spec]))
      .digest("hex")
      .slice(0, 12);
    const bases = path.join(p.dir, "bases");
    const packed = path.join(bases, `${id}.sqfs`);
    if (!(await Bun.file(`${bases}/${id}.json`).exists())) {
      await prepare(p, store, ctx, req, id, work, log);
      await mkdir(bases, { recursive: true });
      const quiet = ["-comp", "lz4", "-noappend", "-no-progress", "-quiet"];
      await run(["mksquashfs", root, `${work}/base.sqfs`, ...quiet]);
      await rename(`${work}/base.sqfs`, packed);
      // Runs start from this index. Taken from the mounted files, so git finds nothing to read again.
      const at = await mountBase(p, id);
      await git({ ...ctx, workTree: at }, ["update-index", "-q", "--refresh"]);
      await rename(ctx.index!, savedIndex(p, id));
      const bytes = (await stat(packed)).size;
      await writeFile(
        `${bases}/${id}.json`,
        JSON.stringify({ id, commit: req.commit, tree: req.tree, depsKey: deps, bytes }),
      );
    }
    const info: BaseInfo = await Bun.file(`${bases}/${id}.json`).json();
    await writeFile(`${work}/current.json`, JSON.stringify(info));
    await rename(`${work}/current.json`, path.join(bases, "current.json"));
    await dropOld(p, id);
    return info;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function fetchArchive(url: string, root: string): Promise<void> {
  const get = 'set -o pipefail; curl -fsSL --retry 2 "$0" | tar -xz --strip-components=1 --no-same-owner -C "$1"';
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
): Promise<void> {
  const root = ctx.workTree!;
  await makeRepoView(store, ctx, { head: req.commit, branch: "main", mergeBase: req.commit });
  await run(["chown", "-R", "hp:hp", root]);
  await makeScratch(path.join(work, "scratch"));
  await rm(path.join(p.dir, "kept", id), { recursive: true, force: true });
  const mounts = await keptMounts(p, id, req.spec);
  for (const [what, command] of [["install", req.spec.install] as const, ["warm-up", req.spec.warm] as const]) {
    if (!command) continue;
    log(`${what}: ${command}`);
    const e = enterCommand({
      root,
      name: p.name,
      cwd: "",
      scratch: path.join(work, "scratch"),
      mounts,
      env: {},
      argv: ["bash", "-c", command],
    });
    const last = await stream(e, log);
    if (last) throw new Error(`the ${what} failed (exit ${last.code}):\n${last.lines.join("\n")}`);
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

/** Runs a command, passing its lines on. Null when it went well, otherwise its code and last lines. */
async function stream(
  e: { cmd: string[]; env: Record<string, string> },
  log: (line: string) => void,
): Promise<{ code: number; lines: string[] } | null> {
  const proc = Bun.spawn(["sh", "-c", 'exec "$@" 2>&1', "sh", ...e.cmd], {
    env: e.env,
    stdin: "ignore",
    stdout: "pipe",
  });
  const lines: string[] = [];
  let rest = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop()!;
    for (const line of parts) {
      log(line);
      lines.push(line);
      if (lines.length > 40) lines.shift();
    }
  }
  if (rest) lines.push(rest);
  const code = await proc.exited;
  return code === 0 ? null : { code, lines };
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
  for (const { id } of old.slice(KEEP - 1)) {
    const at = path.join("/run/heatpipe/bases", p.key, id);
    await run(["umount", "-l", at], { allowFail: true });
    await rm(at, { recursive: true, force: true });
    for (const ext of ["json", "index", "sqfs"]) await rm(`${bases}/${id}.${ext}`, { force: true });
    await rm(path.join(p.dir, "kept", id), { recursive: true, force: true });
  }
}
