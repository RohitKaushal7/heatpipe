import { lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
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
  /** The main branch's name, "main" when the repo doesn't say. */
  mainName: string;
  isRepo: boolean;
  /** New files that aren't sent: likely secrets, the project's excludes, nested repos, names that aren't UTF-8. */
  leftOut: string[];
  /** Files that git ignores and that went along because they were asked for. */
  also: string[];
  ctx: GitCtx;
  /** The user's own ignore rules, for git on the machine to follow too. */
  ignoreText: string;
};

export type SnapshotOptions = {
  /** Where heatpipe keeps its own data about each folder. */
  stateRoot: string;
  /** New files that aren't sent, as in a .gitignore at the project's root. */
  exclude?: string[];
  mainRef?: string;
  maxBytes?: number;
  /** Files and folders, from the root, that go along although git ignores them. */
  also?: string[];
  /** Take exactly this folder, not the repo around it. */
  plain?: boolean;
};

/** New files that are never sent, whatever a project says. Tracked ones are in the repo already. */
const NEVER_SENT = [".env", ".env.*", "*.pem", "*.key", "*.p12", "id_rsa*", "id_ed25519*"];

/** What a name's bytes become here that aren't UTF-8. Written back they'd name another file, which isn't there. */
const NOT_UTF8 = "\ufffd";

const SECRETS = NEVER_SENT.map((p) => new Bun.Glob(p));
export const looksSecret = (file: string): boolean => SECRETS.some((g) => g.match(path.basename(file)));

export class UnsupportedRepoError extends Error {}

/** git's own variables, as set inside a hook, would point every question at another repo. */
export const NO_GIT_ENV = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_PREFIX: undefined,
};

type Repo = { root: string; gitDir: string; commonDir: string; format: string };

async function findRepo(dir: string): Promise<Repo | null> {
  const ask = ["--show-toplevel", "--absolute-git-dir", "--git-common-dir", "--show-object-format"];
  const r = await run(["git", "rev-parse", "--path-format=absolute", ...ask], {
    cwd: dir,
    allowFail: true,
    env: NO_GIT_ENV,
  });
  if (r.code !== 0) return null;
  const [root, gitDir, commonDir, format] = Buffer.from(r.stdout).toString().trimEnd().split("\n");
  return { root: root!, gitDir: gitDir!, commonDir: commonDir!, format: format! };
}

const readText = async (file: string) => ((await Bun.file(file).exists()) ? await Bun.file(file).text() : "");

/** The user's own core.excludesFile and the repo's info/exclude. */
async function userIgnores(dir: string, repo: Repo | null): Promise<string> {
  const ask = ["git", "config", "--type=path", "core.excludesFile"];
  const set = await run(ask, { cwd: dir, allowFail: true, env: NO_GIT_ENV });
  const file =
    Buffer.from(set.stdout).toString().trim() ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "git", "ignore");
  const parts = [await readText(file), repo ? await readText(path.join(repo.commonDir, "info", "exclude")) : ""];
  return parts
    .filter(Boolean)
    .map((t) => (t.endsWith("\n") ? t : `${t}\n`))
    .join("");
}

export async function takeSnapshot(dir: string, o: SnapshotOptions): Promise<Snapshot> {
  const real = Buffer.from((await run(["pwd", "-P"], { cwd: dir })).stdout)
    .toString()
    .trimEnd();
  const around = await findRepo(real);
  const repo = o.plain ? null : around;
  if (repo && repo.format !== "sha1")
    throw new UnsupportedRepoError(`This repo uses ${repo.format} hashes, which heatpipe can't carry yet.`);
  const root = repo?.root ?? real;
  const key = new Bun.CryptoHasher("sha256")
    .update(repo ? root : `${root}\0plain`)
    .digest("hex")
    .slice(0, 16);
  const state = path.join(o.stateRoot, "folders", key);

  // A git dir of our own, which reads the repo's objects and nothing else of it. Neither the repo's settings, attributes and
  // hooks nor ours can then reach the other.
  const gitDir = path.join(state, "git");
  if (!(await Bun.file(path.join(gitDir, "HEAD")).exists())) {
    // Made aside and moved into place whole: another run may be making it at this moment.
    const made = `${gitDir}.${crypto.randomUUID().slice(0, 8)}`;
    await run(["git", "init", "-q", "--bare", made], { env: { ...NO_GIT_ENV, GIT_TEMPLATE_DIR: "" } });
    await mkdir(path.join(made, "objects", "info"), { recursive: true });
    await rename(made, gitDir).catch(() => rm(made, { recursive: true, force: true }));
  }
  const alternates = path.join(gitDir, "objects", "info", "alternates");
  const objects = repo ? `${path.join(repo.commonDir, "objects")}\n` : "";
  if ((await readText(alternates)) !== objects) await writeWhole(alternates, objects);

  const ignoreText = await userIgnores(real, repo);
  const ignoreFile = path.join(state, "ignore");
  if ((await readText(ignoreFile)) !== ignoreText) await writeWhole(ignoreFile, ignoreText);

  // An index of this call's own, so that two runs in one folder never wait for each other or clash.
  const index = path.join(state, `now.${process.pid}.${crypto.randomUUID().slice(0, 8)}`);
  const ctx: GitCtx = { gitDir, workTree: root, index, ignoreFile };
  try {
    const { kept, tracked } = await startIndex(ctx, repo, state);
    const { unwanted, wanted } = await rules(ctx, real, around, o, state);
    const leftOut: string[] = [];
    await addAll(ctx, async (news) => {
      leftOut.push(...(await forget(ctx, tracked, unwanted)));
      const nested = news.filter((f) => f.endsWith("/"));
      const unreadable = news.filter((f) => !f.endsWith("/") && f.includes(NOT_UTF8));
      const plain = news.filter((f) => !f.endsWith("/") && !f.includes(NOT_UTF8));
      const { silent, named } = await unwanted(plain);
      const add = plain.filter((f) => !silent.has(f) && !named.has(f));
      await refuseLarge(root, add, o.maxBytes ?? MAX_SEND);
      leftOut.push(...nested, ...unreadable, ...named);
      return [...add, ...wanted.filter((f) => !news.includes(f))];
    });
    const asked = await addAsked(ctx, root, o.also ?? []);
    leftOut.push(...asked.leftOut);
    await refuseUnsupported(ctx, root, repo);

    const theirs: GitCtx | null = repo && { gitDir: repo.gitDir };
    const commitOf = (ref: string) =>
      theirs ? gitMaybe(theirs, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]) : null;
    // origin/HEAD says which branch is the main one, "main" or an older repo's "master".
    const said = theirs && !o.mainRef && (await gitMaybe(theirs, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]));
    const mainRef = o.mainRef ?? (said || "refs/remotes/origin/main");
    const [tree, head, branch, main] = await Promise.all([
      git(ctx, ["write-tree"]),
      commitOf("HEAD"),
      theirs && gitMaybe(theirs, ["symbolic-ref", "-q", "--short", "HEAD"]),
      commitOf(mainRef),
    ]);
    const mergeBase = theirs && head && main ? await gitMaybe(theirs, ["merge-base", head, main]) : null;
    const commit = await git(ctx, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", "heatpipe snapshot"]);
    await rename(index, kept);
    const own = { root, cwd: path.relative(root, real), isRepo: repo !== null, leftOut: leftOut.sort(), ignoreText };
    return {
      ...own,
      also: asked.files,
      mainName: mainRef.replace("refs/remotes/origin/", ""),
      tree,
      commit,
      head,
      branch,
      mergeBase,
      ctx: { ...ctx, index: kept },
    };
  } finally {
    await rm(index, { force: true });
  }
}

/** Adds what git ignores but a command needs. A folder that git knows something of is as git knows it. */
async function addAsked(ctx: GitCtx, root: string, asked: string[]): Promise<{ files: string[]; leftOut: string[] }> {
  const files: string[] = [];
  const leftOut: string[] = [];
  const names = [...new Set(asked.map((f) => path.normalize(f).replace(/\/+$/, "")))];
  if (names.length === 0) return { files, leftOut };
  const known = await gitList(ctx, ["ls-files", "-z", "--", ...names]);
  for (const name of names) {
    if (known.some((k) => k === name || k.startsWith(`${name}/`))) continue;
    const s = await lstat(path.join(root, name)).catch(() => null);
    if (s && !s.isDirectory()) files.push(name);
    if (!s?.isDirectory()) continue;
    for (const f of await gitList(ctx, ["ls-files", "-o", "-z", "--", name]))
      (f.endsWith("/") || f.includes(NOT_UTF8) || looksSecret(f) ? leftOut : files).push(f);
  }
  await refuseLarge(root, files, MAX_SEND);
  if (files.length > 0) await git(ctx, ["update-index", "--add", "--remove", "-z", "--stdin"], files.join("\0"));
  return { files: files.sort(), leftOut };
}

/** Our index of a folder is quicker to start from, since it knows the files as last seen. But the repo's says what is tracked,
 * so ours belongs to one exact state of it, and carries that state's hash in its name: after a run that failed half-way, or
 * beside one still going, there is no way to take ours for a state it doesn't belong to. */
async function startIndex(ctx: GitCtx, repo: Repo | null, state: string): Promise<{ kept: string; tracked: string[] }> {
  const theirs = repo && path.join(repo.gitDir, "index");
  const time = theirs ? ((await stat(theirs).catch(() => null))?.mtimeMs ?? 0) : 0;
  const bytes = theirs ? await readFile(theirs).catch(() => null) : null;
  const id = bytes ? Bun.hash(bytes).toString(16) : "none";
  const kept = path.join(state, `index.${id}`);
  const list = path.join(state, `tracked.${id}`);

  // The time first: should the file be replaced in between, ours then looks older than it is, which only costs a second look.
  const ours = await stat(kept).catch(() => null);
  const copied = ours && (await readFile(kept).catch(() => null));
  const names = bytes ? await readFile(list, "utf8").catch(() => null) : "";
  if (ours && copied && names !== null) {
    await putIndex(ctx.index!, copied, ours.mtimeMs);
    return { kept, tracked: names.split("\0").filter(Boolean) };
  }
  // (never this state's own: another run may be reading them)
  for (const f of await readdir(state))
    if (/^(index|tracked)\./.test(f) && !f.endsWith(`.${id}`)) await rm(path.join(state, f), { force: true });
  if (!bytes) return { kept, tracked: [] };

  await putIndex(ctx.index!, bytes, time);
  // A split index keeps most of itself in another file of the repo's. Joined here, in our copy. git has to know where the files
  // are for it: writing an index, it marks those that changed in the second the old one was written, which nothing shows later.
  if (bytes.includes("link"))
    await git({ gitDir: repo!.gitDir, workTree: ctx.workTree, index: ctx.index }, ["update-index", "--no-split-index"]);
  // git skips files with these marks, edits and all.
  const flagged = (await gitList(ctx, ["ls-files", "-v", "-z"]))
    .filter((l) => /^[a-zS]/.test(l))
    .map((l) => l.slice(2));
  if (flagged.length > 0) {
    await git(ctx, ["update-index", "--no-assume-unchanged", "-z", "--stdin"], flagged.join("\0"));
    await git(ctx, ["update-index", "--no-skip-worktree", "-z", "--stdin"], flagged.join("\0"));
  }
  await rereadConverted(ctx);
  const tracked = await gitList(ctx, ["ls-files", "-z"]);
  await writeWhole(list, tracked.join("\0"));
  return { kept, tracked };
}

/** The repo's index calls a file unchanged when git's converted form of it is: a file with CRLF on disk that is stored with LF.
 * We want what's on disk, so wherever the two sizes differ the file is read again. Only needed when the repo's index changed. */
async function rereadConverted(ctx: GitCtx): Promise<void> {
  const entries = await gitList(ctx, ["ls-files", "-z", "--format=%(objectsize) %(path)"]);
  const stale = await Promise.all(
    entries.map(async (e) => {
      const at = e.indexOf(" ");
      const file = e.slice(at + 1);
      const s = await lstat(path.join(ctx.workTree!, file)).catch(() => null);
      return s && !s.isDirectory() && s.size !== Number(e.slice(0, at)) ? file : "";
    }),
  );
  const files = stale.filter(Boolean).join("\0");
  if (!files) return;
  await git(ctx, ["update-index", "--force-remove", "-z", "--stdin"], files);
  await git(ctx, ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], files);
}

/** Whether a path is a file in this folder itself, not something seen through a link on the way. */
async function isHere(root: string, file: string, seen: Map<string, Promise<boolean>>): Promise<boolean> {
  const dir = path.dirname(file);
  if (dir !== ".") {
    let ok = seen.get(dir);
    if (!ok) {
      ok = lstat(path.join(root, dir)).then(
        async (s) => s.isDirectory() && (await isHere(root, dir, seen)),
        () => false,
      );
      seen.set(dir, ok);
    }
    if (!(await ok)) return false;
  }
  return (await lstat(path.join(root, file)).catch(() => null)) !== null;
}

/** For files that several runs share: a reader sees the old one or the new one, never half of it. */
async function writeWhole(file: string, text: string): Promise<void> {
  const part = path.join(path.dirname(file), `part.${crypto.randomUUID().slice(0, 8)}`); // (a name no tidying up matches)
  await writeFile(part, text);
  await rename(part, file);
}

/** git trusts a file's saved size and time only if the index was written later than the file. A copy made now would look
 * later than it is, so it keeps the original's time, rounded down. */
async function putIndex(to: string, bytes: Uint8Array, mtimeMs: number): Promise<void> {
  await writeFile(to, bytes);
  const time = Math.floor(mtimeMs) / 1000;
  await utimes(to, time, time);
}

type Unwanted = (files: string[]) => Promise<{ silent: Set<string>; named: Set<string> }>;

/** Which new files stay behind. `silent`: git ignores them. `named`: the user should hear about it. `wanted` are files that go
 * along although the folder's own rules ignore them, because the repo around it tracks them. */
async function rules(
  ctx: GitCtx,
  real: string,
  around: Repo | null,
  o: SnapshotOptions,
  state: string,
): Promise<{ unwanted: Unwanted; wanted: string[] }> {
  let ignored: string[] = [];
  let wanted: string[] = [];
  const prefix = o.plain && around ? path.relative(around.root, real) : "";
  if (o.plain && around) {
    const theirs: GitCtx = { gitDir: around.gitDir, workTree: around.root, ignoreFile: ctx.ignoreFile };
    const itself =
      prefix && (await gitMaybe({ ...theirs, globs: true }, ["check-ignore", "-q", "--no-index", `./${prefix}`]));
    if (itself === null || !prefix) {
      const under = ["-z", "--", prefix || "."];
      const cut = (files: string[]) => files.map((f) => (prefix ? f.slice(prefix.length + 1) : f));
      ignored = cut(await gitList(theirs, ["ls-files", "-o", "-i", "--exclude-standard", "--directory", ...under]));
      const there = await Promise.all(
        cut(await gitList(theirs, ["ls-files", ...under])).map(async (f) =>
          (await lstat(path.join(real, f)).catch(() => null)) ? f : "",
        ),
      );
      wanted = there.filter(Boolean);
    }
  }
  const isIgnored = (f: string) => ignored.some((i) => f === i || (i.endsWith("/") && f.startsWith(i)));
  const patterns = [...(o.exclude ?? []), ...NEVER_SENT];
  return {
    wanted,
    async unwanted(files) {
      const silent = new Set(files.filter(isIgnored));
      const rest = files.filter((f) => !silent.has(f));
      const named = await matching(rest, prefix, patterns, state);
      return { silent, named };
    },
  };
}

/** Our kept index takes a new file it once held for a tracked one, so rules made since then have to be applied to it here. */
async function forget(ctx: GitCtx, tracked: string[], unwanted: Unwanted): Promise<string[]> {
  const known = new Set(tracked);
  const held = (await gitList(ctx, ["ls-files", "-z"])).filter((f) => !known.has(f));
  if (held.length === 0) return [];
  const seen = new Map<string, Promise<boolean>>();
  const here = await Promise.all(held.map((f) => isHere(ctx.workTree!, f, seen)));
  const news = held.filter((_, i) => here[i]); // (git won't judge a path that now leads through a link)
  const asked = news.map((f) => `./${f}`).join("\0");
  const ignored =
    (await gitMaybe({ ...ctx, globs: true }, ["check-ignore", "--no-index", "-z", "--stdin"], asked)) ?? "";
  const gone = new Set(
    ignored
      .split("\0")
      .filter(Boolean)
      .map((f) => f.slice(2)),
  );
  const { silent, named } = await unwanted(news.filter((f) => !gone.has(f)));
  const drop = [...held.filter((_, i) => !here[i]), ...gone, ...silent, ...named];
  if (drop.length > 0) await git(ctx, ["update-index", "--force-remove", "-z", "--stdin"], drop.join("\0"));
  return [...named];
}

/** Which of these paths the patterns match, by git's own rules and nothing else: an empty work tree has no .gitignore. */
async function matching(files: string[], prefix: string, patterns: string[], state: string): Promise<Set<string>> {
  if (files.length === 0) return new Set();
  const empty = path.join(state, "empty");
  await mkdir(empty, { recursive: true });
  const ignoreFile = path.join(state, `leave-out.${Bun.hash(patterns.join("\n")).toString(16)}`);
  if (!(await Bun.file(ignoreFile).exists())) await writeWhole(ignoreFile, `${patterns.join("\n")}\n`);
  const ctx: GitCtx = { gitDir: path.join(state, "git"), workTree: empty, ignoreFile, globs: true };
  const start = prefix ? `./${prefix}/` : "./"; // (without "./" a path like ":x" would be read as a pattern)
  const asked = files.map((f) => `${start}${f}`).join("\0");
  const hit = await gitMaybe(ctx, ["check-ignore", "--no-index", "-z", "--stdin"], asked);
  return new Set(
    (hit ?? "")
      .split("\0")
      .filter(Boolean)
      .map((f) => f.slice(start.length)),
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
        `${path.relative(root, file)} sets ${found[1]}: git on the machine would see those files as changed, so heatpipe can't carry them yet.`,
      );
  }
}
