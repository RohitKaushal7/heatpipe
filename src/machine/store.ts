import { copyFile, mkdir, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Have, Pack } from "../laptop/pack.ts";
import type { Snapshot } from "../laptop/snapshot.ts";
import { addAll, type GitCtx, git } from "../shared/git.ts";
import { run } from "../shared/proc.ts";

/** How many of its newest commits a machine names. Each is one more thing a pack can lean on, and 41 bytes in every hello. */
const NAMED = 50;

/** A project's git objects on a machine. Runs only add to it, several at once, so what it holds is kept as one small file
 * per commit rather than in a list that two runs could write over each other. */
export type Store = {
  gitDir: string;
  have(): Promise<Have>;
  /** Takes the pack in, whole or not at all, and from then on claims `commit`. */
  add(pack: Pack, commit: string): Promise<void>;
};

export function openStore(dir: string): Promise<Store> {
  // Opened once for all: several first commands at the same moment would each try to make it.
  const there = opened.get(dir);
  if (there) return there;
  const store = makeStore(dir);
  opened.set(dir, store);
  store.catch(() => opened.delete(dir));
  return store;
}
const opened = new Map<string, Promise<Store>>();
/** Its folder is gone: whoever opens it next makes a new one. */
export const forgetStore = (dir: string): void => void opened.delete(dir);

async function makeStore(dir: string): Promise<Store> {
  const held = path.join(dir, "heatpipe", "have");
  const cuts = path.join(dir, "heatpipe", "shallow");
  if (!(await Bun.file(path.join(dir, "HEAD")).exists()))
    await run(["git", "init", "-q", "--bare", dir], { env: { GIT_DIR: undefined, GIT_TEMPLATE_DIR: "" } });
  await Promise.all([mkdir(held, { recursive: true }), mkdir(cuts, { recursive: true })]);
  return {
    gitDir: dir,
    async have() {
      const [commits, shallow] = await Promise.all([readdir(held), readdir(cuts)]);
      const times = await Promise.all(commits.map(async (c) => ({ c, at: (await stat(path.join(held, c))).mtimeMs })));
      return {
        commits: times
          .sort((a, b) => b.at - a.at)
          .slice(0, NAMED)
          .map((t) => t.c),
        shallow,
      };
    },
    async add(pack, commit) {
      if (pack.bytes.length > 0) await git({ gitDir: dir }, ["index-pack", "--stdin", "--fix-thin"], pack.bytes);
      for (const c of pack.whole) await rm(path.join(cuts, c), { force: true });
      for (const c of pack.shallow) await writeFile(path.join(cuts, c), "");
      const mark = path.join(held, commit);
      await writeFile(mark, "");
      await utimes(mark, new Date(), new Date());
    },
  };
}

/** From this many packs on they are put together. */
const MANY = 100;
/** Every run leaves a small pack, and git looks through all of them each time. */
export async function hasManyPacks(dir: string, many = MANY): Promise<boolean> {
  const all = await readdir(path.join(dir, "objects", "pack")).catch(() => []);
  return all.filter((f) => f.endsWith(".pack")).length >= many;
}
/** Puts them together, and drops nothing: most of what they hold is named by no branch, so git itself would take it for rubbish. Nothing
 * may be running. */
export async function tidyStore(dir: string): Promise<void> {
  await rm(path.join(dir, "objects", "pack", "multi-pack-index.lock"), { force: true }); // (left by one that was interrupted)
  const ctx = { gitDir: dir };
  await git(ctx, ["multi-pack-index", "write"]);
  await git(ctx, ["multi-pack-index", "repack", "--batch-size=0"]);
  await git(ctx, ["multi-pack-index", "expire"]);
}

/** Changes the work tree from one tree to another, touching only the files that differ. */
export async function applyTree(ctx: GitCtx, from: string | null, to: string): Promise<void> {
  if (from) await git(ctx, ["read-tree", "-m", "-u", from, to]);
  else await git(ctx, ["read-tree", "--reset", "-u", to]);
}

/** The work tree's own fingerprint, worked out from what is on disk. */
export async function fingerprint(ctx: GitCtx): Promise<string> {
  await addAll(ctx);
  return git(ctx, ["write-tree"]);
}

export type View = Pick<Snapshot, "head" | "branch" | "mergeBase" | "mainName"> & Pick<Pack, "shallow">;

/** Gives the folder a .git that answers as the laptop's does: the same HEAD and branch, the same uncommitted changes, and
 * origin's main branch at the merge base, where history is cut. Written by hand: `git init` and friends would be six processes. */
export async function makeRepoView(store: Store, ctx: GitCtx, view: View): Promise<void> {
  const dir = path.join(ctx.workTree!, ".git");
  const put = async (file: string, text: string) => {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  };
  // The files come out of a packed base, where only their size and whole seconds are kept.
  await put(
    "config",
    "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\ttrustctime = false\n\tcheckStat = minimal\n[advice]\n\tgraftFileDeprecated = false\n",
  );
  await put("objects/info/alternates", `${path.join(store.gitDir, "objects")}\n`);
  await mkdir(path.join(dir, "refs", "heads"), { recursive: true });
  await put("HEAD", view.branch || !view.head ? `ref: refs/heads/${view.branch ?? "main"}\n` : `${view.head}\n`);
  if (!view.head) return;
  // A branch that merged main in left it at several places. They are all behind the merge base, which git can't see when it is
  // cut off there, and would count them as the branch's own. So they are named as its parents.
  const at = view.mergeBase;
  const cuts = (await store.have()).shallow;
  const behind = at && cuts.includes(at) ? view.shallow.filter((c) => c !== at) : [];
  if (behind.length > 0) await put("info/grafts", `${[at, ...behind].join(" ")}\n`);
  const left = behind.length > 0 ? cuts.filter((c) => c !== at) : cuts;
  await put("shallow", left.map((c) => `${c}\n`).join(""));
  if (view.mergeBase) await put(`refs/remotes/origin/${view.mainName}`, `${view.mergeBase}\n`);
  if (view.branch) await put(`refs/heads/${view.branch}`, `${view.head}\n`);
  // Reading HEAD into the index this way keeps the files' saved times, so the first `git status` has nothing to re-read.
  const own: GitCtx = { gitDir: dir, workTree: ctx.workTree, machine: true, index: ctx.index };
  const made = `${ctx.index}.view`; // (git can only write it beside the other index)
  await git(own, ["read-tree", "-m", `--index-output=${made}`, view.head]);
  await copyFile(made, path.join(dir, "index"));
  // Whole seconds can't tell a file written now from one the command changes a moment later. An index that looks older than
  // the files makes git read those few again.
  const before = Math.floor(Date.now() / 1000) - 2;
  await utimes(path.join(dir, "index"), before, before);
}
