import { copyFile, lstat, mkdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { addAll, type GitCtx, git, gitList, gitMaybe } from "../shared/git.ts";
import { run } from "../shared/proc.ts";
import { LargePackError, MAX_SEND } from "./pack.ts";

export type Snapshot = {
  root: string;
  /** Where in the root the user is, "" for the root itself. */
  cwd: string;
  /** The fingerprint. */
  tree: string;
  /** A commit of the tree on top of HEAD, the same for the same content. */
  commit: string;
  head: string | null;
  branch: string | null;
  mergeBase: string | null;
  isRepo: boolean;
  /** New files that aren't sent: likely secrets, the project's excludes, nested repos. */
  leftOut: string[];
  ctx: GitCtx;
  /** The user's own ignore rules, for git on the machine to follow too. */
  ignoreText: string;
};

/** New files that are never sent, whatever a project says. Tracked ones are in the repo already. */
const NEVER_SENT = [".env", ".env.*", "*.pem", "*.key", "*.p12", "id_rsa*", "id_ed25519*"];

export class UnsupportedRepoError extends Error {}

type Repo = { root: string; gitDir: string; commonDir: string };

async function findRepo(dir: string): Promise<Repo | null> {
  const r = await run(
    ["git", "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
    { cwd: dir, allowFail: true, env: { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } },
  );
  if (r.code !== 0) return null;
  const [root, gitDir, commonDir] = Buffer.from(r.stdout).toString().trimEnd().split("\n");
  return { root: root!, gitDir: gitDir!, commonDir: commonDir! };
}

const readText = async (file: string) => ((await Bun.file(file).exists()) ? await Bun.file(file).text() : "");

/** The user's own core.excludesFile and the repo's info/exclude. */
async function userIgnores(dir: string, repo: Repo | null): Promise<string> {
  const set = await run(["git", "config", "--type=path", "core.excludesFile"], { cwd: dir, allowFail: true });
  const file =
    Buffer.from(set.stdout).toString().trim() ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "git", "ignore");
  const parts = [await readText(file), repo ? await readText(path.join(repo.commonDir, "info", "exclude")) : ""];
  return parts
    .filter(Boolean)
    .map((t) => (t.endsWith("\n") ? t : `${t}\n`))
    .join("");
}

export async function takeSnapshot(
  dir: string,
  o: { stateRoot: string; exclude?: string[]; mainRef?: string; maxBytes?: number; plain?: boolean },
): Promise<Snapshot> {
  const here = (await run(["pwd", "-P"], { cwd: dir })).stdout;
  const real = Buffer.from(here).toString().trimEnd();
  const repo = o.plain ? null : await findRepo(real);
  const root = repo?.root ?? real;
  const state = path.join(
    o.stateRoot,
    "folders",
    new Bun.CryptoHasher("sha256")
      .update(repo ? root : `${root}\0plain`)
      .digest("hex")
      .slice(0, 16),
  );
  const objects = path.join(state, "objects");
  await mkdir(path.join(objects, "info"), { recursive: true });

  let gitDir = repo?.gitDir;
  if (repo) await writeFile(path.join(objects, "info", "alternates"), `${path.join(repo.commonDir, "objects")}\n`);
  else {
    gitDir = path.join(state, "git");
    if (!(await Bun.file(path.join(gitDir, "HEAD")).exists()))
      await run(["git", "init", "-q", "--bare", gitDir], { env: { GIT_DIR: undefined, GIT_TEMPLATE_DIR: "" } });
  }

  const ignoreText = await userIgnores(real, repo);
  const ignoreFile = path.join(state, "ignore");
  await writeFile(ignoreFile, ignoreText);

  // An index of this call's own, so that two runs in one folder never wait for each other or clash.
  const kept = path.join(state, "index");
  const index = `${kept}.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
  const ctx: GitCtx = { gitDir: gitDir!, workTree: root, index, objects, ignoreFile };
  try {
    if (repo) await startFromRepoIndex(ctx, path.join(repo.gitDir, "index"), kept, index);
    else await copyIndex(kept, index);

    const leftOut = await addAll(ctx, async (news) => {
      const out = await matching(news, [...(o.exclude ?? []), ...NEVER_SENT], state);
      await refuseLarge(
        root,
        news.filter((f) => !out.has(f)),
        o.maxBytes ?? MAX_SEND,
      );
      return out;
    });
    await refuseUnsupported(ctx, root, repo);
    const commitOf = (ref: string) => gitMaybe(ctx, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
    const [tree, head, branch, main] = await Promise.all([
      git(ctx, ["write-tree"]),
      repo ? commitOf("HEAD") : null,
      repo ? gitMaybe(ctx, ["symbolic-ref", "-q", "--short", "HEAD"]) : null,
      repo
        ? o.mainRef
          ? commitOf(o.mainRef)
          : commitOf("refs/remotes/origin/HEAD").then((c) => c ?? commitOf("refs/remotes/origin/main"))
        : null,
    ]);
    const mergeBase = head && main ? await gitMaybe(ctx, ["merge-base", head, main]) : null;
    const commit = await git(ctx, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", "heatpipe snapshot"]);
    await rename(index, kept);
    return {
      root,
      cwd: path.relative(root, real),
      tree,
      commit,
      head,
      branch,
      mergeBase,
      isRepo: repo !== null,
      leftOut,
      ctx: { ...ctx, index: kept },
      ignoreText,
    };
  } finally {
    await rm(index, { force: true });
  }
}

/** git trusts a file's saved size and time only if the index was written later than the file. A copy made now would look
 * later than it is, so it keeps the original's time, rounded down. */
async function copyIndex(from: string, to: string): Promise<boolean> {
  const s = await stat(from).catch(() => null);
  if (!s) return false;
  await copyFile(from, to);
  const time = Math.floor(s.mtimeMs) / 1000;
  await utimes(to, time, time);
  return true;
}

/** Our kept index is quicker (it knows the files as last seen), but the repo's says what is tracked: start from the repo's
 * whenever it has changed. */
async function startFromRepoIndex(ctx: GitCtx, theirs: string, kept: string, index: string): Promise<void> {
  const seenFile = `${kept}.seen`;
  const file = Bun.file(theirs);
  const now = (await file.exists()) ? Bun.hash(await file.bytes()).toString(16) : "none";
  if (now === (await readText(seenFile)) && (await copyIndex(kept, index))) return;
  await copyIndex(theirs, index);
  // git skips files with these marks, edits and all.
  const flagged = (await gitList(ctx, ["ls-files", "-v", "-z"]))
    .filter((l) => /^[a-zS]/.test(l))
    .map((l) => l.slice(2));
  if (flagged.length > 0) {
    await git(ctx, ["update-index", "--no-assume-unchanged", "-z", "--stdin"], flagged.join("\0"));
    await git(ctx, ["update-index", "--no-skip-worktree", "-z", "--stdin"], flagged.join("\0"));
  }
  await writeFile(seenFile, now);
}

/** Which of these paths the patterns match, by git's own rules and nothing else: an empty work tree has no .gitignore. */
async function matching(paths: string[], patterns: string[], state: string): Promise<Set<string>> {
  const empty = path.join(state, "empty");
  const gitDir = path.join(empty, ".git");
  if (!(await Bun.file(path.join(gitDir, "HEAD")).exists()))
    await run(["git", "init", "-q", empty], { env: { GIT_DIR: undefined, GIT_TEMPLATE_DIR: "" } });
  const ignoreFile = path.join(state, `leave-out.${Bun.hash(patterns.join("\n")).toString(16)}`);
  await writeFile(ignoreFile, `${patterns.join("\n")}\n`);
  const ctx: GitCtx = { gitDir, workTree: empty, ignoreFile, globs: true };
  // "./" first: a path like ":x" would otherwise be read as a pattern.
  const asked = paths.map((p) => `./${p}`).join("\0");
  const hit = await gitMaybe(ctx, ["check-ignore", "--no-index", "-z", "--stdin"], asked);
  return new Set(
    (hit ?? "")
      .split("\0")
      .filter(Boolean)
      .map((p) => p.slice(2)),
  );
}

/** By size on disk, before git reads them: hashing a long video takes minutes. */
async function refuseLarge(root: string, news: string[], max: number): Promise<void> {
  const files = await Promise.all(
    news.map(async (f) => ({ path: f, bytes: (await lstat(path.join(root, f)).catch(() => null))?.size ?? 0 })),
  );
  const total = files.reduce((n, f) => n + f.bytes, 0);
  if (total > max) throw new LargePackError(total, files);
}

async function refuseUnsupported(ctx: GitCtx, root: string, repo: Repo | null): Promise<void> {
  const attributes = repo ? [path.join(repo.commonDir, "info", "attributes")] : [];
  for (const line of await gitList(ctx, ["ls-files", "-s", "-z"])) {
    const file = line.slice(line.indexOf("\t") + 1);
    if (line.startsWith("160000"))
      throw new UnsupportedRepoError(`${file} is a submodule. heatpipe can't carry those yet.`);
    if (file === ".gitattributes" || file.endsWith("/.gitattributes")) attributes.push(path.join(root, file));
  }
  for (const file of attributes) {
    const found = (await readText(file)).match(/^[^#\n]*\s((?:filter|working-tree-encoding)=\S+|ident)(?=\s|$)/m);
    if (found)
      throw new UnsupportedRepoError(
        `${path.relative(root, file)} sets ${found[1]}: git stores those files differently from what's on disk, so heatpipe can't check them yet.`,
      );
  }
}
