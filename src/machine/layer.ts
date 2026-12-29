import { chown, copyFile, mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { type GitCtx, gitList, gitMaybe } from "../shared/git.ts";
import { run } from "../shared/proc.ts";
import type { BaseInfo, SentFolder } from "../shared/protocol.ts";
import { dropBase, hasIndex, mountAll, mountBase, savedIndex } from "./base.ts";
import { HOME, type ProjectDirs } from "./dirs.ts";
import { HP } from "./enter.ts";
import { applyTree, fingerprint, makeRepoView, type Store } from "./store.ts";

/** Each run has a folder here, by its name. */
export const RUNS = path.join(HOME, "runs");

export class MismatchError extends Error {}

export type Layer = {
  root: string;
  ctx: GitCtx;
  /** The base under it. None if the folder doesn't fit on it. */
  base: BaseInfo | null;
  ms: { apply: number; verify: number };
};

/** Lets go of a run's folder. Unmounting is quick; deleting is left to a process of its own. */
export async function dropRunDir(dir: string): Promise<void> {
  const mounts = (await Bun.file("/proc/mounts").text())
    .split("\n")
    .map((l) => l.split(" ")[1] ?? "")
    .filter((at) => at.startsWith(`${dir}/`));
  for (const at of mounts.reverse()) await run(["umount", "-l", at], { allowFail: true });
  // --one-file-system: should a mount be left after all, what is under it is not ours to delete.
  await run(["setsid", "-f", "rm", "-rf", "--one-file-system", dir], { allowFail: true });
}

/** Clears up after a runner that ended, and its commands with it. Only for one that has just started. */
export async function sweepRuns(): Promise<void> {
  for (const name of await readdir(RUNS).catch(() => [])) await dropRunDir(path.join(RUNS, name));
}

/** The laptop's folder in a layer of its own, checked. If it doesn't come out right on the base (a branch may ignore other
 * files than main does), it is made once more from nothing. A command must never start in a copy that differs. */
export async function openLayer(
  p: ProjectDirs,
  store: Store,
  sent: SentFolder,
  wanted: BaseInfo | null,
  dir: string,
): Promise<Layer> {
  let differs = "";
  for (const base of wanted ? [wanted, null] : [null]) {
    const at = path.join(dir, base ? "on-base" : "from-nothing");
    const start = performance.now();
    let ctx: GitCtx;
    try {
      if (base) await usable(p, base.id);
      ctx = await fill(p, store, sent, base, at);
    } catch (e) {
      if (!base || /ENOSPC|No space left/.test(`${e}`)) throw e;
      console.error(`${p.key} goes on without its base ${base.id}: ${(e as Error).message}`);
      continue;
    }
    const applied = performance.now();
    const got = await fingerprint(ctx);
    if (got !== sent.tree) {
      const files = await gitList(ctx, ["diff-tree", "-r", "-z", "--name-only", sent.tree, got]);
      differs = `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;
      continue;
    }
    if (sent.isRepo) {
      await makeRepoView(store, ctx, sent);
      await run(["chown", "-R", "hp:hp", path.join(ctx.workTree!, ".git")]);
    }
    return { root: ctx.workTree!, ctx, base, ms: { apply: applied - start, verify: performance.now() - applied } };
  }
  throw new MismatchError(
    `The machine's copy of ${sent.laptopPath} doesn't match your laptop, so the command wasn't started. Files that differ: ${differs}`,
  );
}

/** Throws if this base is damaged, as by a power cut while it was written, and takes it away: this run takes longer without it, and the next
 * one has a new base. */
async function usable(p: ProjectDirs, id: string): Promise<void> {
  try {
    await mountAll(p, id);
  } catch (e) {
    await dropBase(p, id, { isMounted: false });
    throw e;
  }
  if (await hasIndex(p, id)) return;
  await dropBase(p, id, { isMounted: true });
  throw new Error("what git knows of its files can't be read");
}

/** Which of the sent files the command changed or deleted. Asked once, when it has ended. */
export function changedIn(layer: Layer): Promise<string[]> {
  let changed = found.get(layer);
  if (!changed) {
    changed = (async () => {
      // Whole seconds can't tell a file sent just now from one changed right after. With an index that looks older than all of
      // them, git compares those few by content.
      const before = Math.floor(Date.now() / 1000) - 7 * 24 * 3600;
      await utimes(layer.ctx.index!, before, before);
      await gitMaybe(layer.ctx, ["update-index", "-q", "--refresh"]); // (one that was only touched is as it was)
      return gitList(layer.ctx, ["diff-files", "--name-only", "-z"]);
    })();
    found.set(layer, changed);
  }
  return changed;
}
const found = new WeakMap<Layer, Promise<string[]>>();

/** Which of the sent files the command left as they were. */
export async function untouched(layer: Layer): Promise<Set<string>> {
  const [all, changed] = await Promise.all([gitList(layer.ctx, ["ls-files", "-z"]), changedIn(layer)]);
  const same = new Set(all);
  for (const f of changed) same.delete(f);
  return same;
}

async function fill(
  p: ProjectDirs,
  store: Store,
  sent: SentFolder,
  base: BaseInfo | null,
  at: string,
): Promise<GitCtx> {
  const [upper, work, root, objects] = ["upper", "work", "root", "objects"].map((d) => path.join(at, d)) as [
    string,
    string,
    string,
    string,
  ];
  for (const d of [upper, work, root, path.join(objects, "info")]) await mkdir(d, { recursive: true });
  const ctx: GitCtx = {
    gitDir: store.gitDir,
    workTree: root,
    index: path.join(at, "index"),
    objects,
    ignoreFile: path.join(at, "ignore"),
    machine: true,
    user: "hp",
  };
  const empty = path.join(HOME, "empty");
  await mkdir(empty, { recursive: true });
  const lower = base ? await mountBase(p, base.id) : empty;
  // (volatile: as in enter.sh)
  const layers = `lowerdir=${lower},upperdir=${upper},workdir=${work}`;
  const mount = (o: string) => ["mount", "-t", "overlay", "overlay", "-o", o, root];
  const got = await run(mount(`${layers},volatile`), { allowFail: true });
  if (got.code !== 0) await run(mount(layers));
  await writeFile(ctx.ignoreFile!, sent.ignoreText);
  await writeFile(path.join(objects, "info", "alternates"), `${path.join(store.gitDir, "objects")}\n`);
  if (base) await copyFile(savedIndex(p, base.id), ctx.index!);
  for (const f of [at, root, objects, ...(base ? [ctx.index!] : [])]) await chown(f, HP, HP);
  await applyTree(ctx, base?.tree ?? null, sent.tree);
  return ctx;
}
