import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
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

export async function openStore(dir: string): Promise<Store> {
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
      for (const c of pack.shallow) await writeFile(path.join(cuts, c), "");
      const mark = path.join(held, commit);
      await writeFile(mark, "");
      await utimes(mark, new Date(), new Date());
    },
  };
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

export type View = Pick<Snapshot, "head" | "branch" | "mergeBase">;

/** Gives the folder a .git that answers as the laptop's does: the same HEAD and branch, the same uncommitted changes, and
 * `origin/main` at the merge base, where history is cut. */
export async function makeRepoView(store: Store, ctx: GitCtx, view: View): Promise<void> {
  const dir = path.join(ctx.workTree!, ".git");
  await run(["git", "init", "-q", "-b", view.branch ?? "main", ctx.workTree!], {
    env: { GIT_DIR: undefined, GIT_TEMPLATE_DIR: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  const own: GitCtx = { gitDir: dir, workTree: ctx.workTree, machine: true };
  await writeFile(path.join(dir, "objects/info/alternates"), `${path.join(store.gitDir, "objects")}\n`);
  await git(own, ["config", "core.trustctime", "false"]);
  await git(own, ["config", "core.checkStat", "minimal"]);
  if (!view.head) return;
  const { shallow } = await store.have();
  await writeFile(path.join(dir, "shallow"), shallow.map((c) => `${c}\n`).join(""));
  const refs = [
    ...(view.mergeBase ? [`create refs/remotes/origin/main ${view.mergeBase}`] : []),
    view.branch ? `create refs/heads/${view.branch} ${view.head}` : `option no-deref\nupdate HEAD ${view.head}`,
  ];
  await git(own, ["update-ref", "--stdin"], `${refs.join("\n")}\n`);
  // Reading HEAD into the index this way keeps the files' saved times, so the first `git status` has nothing to re-read.
  await git({ ...own, index: ctx.index }, ["read-tree", "-m", `--index-output=${path.join(dir, "index")}`, view.head]);
}
