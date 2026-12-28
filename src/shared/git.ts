import { ProcError, type RunOptions, run } from "./proc.ts";

/** Which git data to work on. Everything is explicit, so a call can't reach the user's own index or objects by accident. */
export type GitCtx = {
  gitDir: string;
  workTree?: string;
  index?: string;
  /** Where new objects go; the repo's own objects are read through its alternates. */
  objects?: string;
  /** Used as core.excludesFile. */
  ignoreFile?: string;
  /** On a machine, files come out of a packed base: only their size and time say anything. */
  machine?: boolean;
  /** On a machine: git runs as this user, so what it writes is theirs. */
  user?: string;
  /** check-ignore refuses to run with literal paths on. */
  globs?: boolean;
};

/** The same names and dates every time, so the same content is the same commit. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "heatpipe",
  GIT_AUTHOR_EMAIL: "heatpipe@localhost",
  GIT_AUTHOR_DATE: "@0 +0000",
  GIT_COMMITTER_NAME: "heatpipe",
  GIT_COMMITTER_EMAIL: "heatpipe@localhost",
  GIT_COMMITTER_DATE: "@0 +0000",
};

function spawnGit(ctx: GitCtx, args: string[], o: Pick<RunOptions, "input" | "allowFail">) {
  const settings = [
    "core.fsmonitor=false",
    "core.untrackedCache=false",
    "core.quotePath=false",
    "gc.auto=0",
    ...(ctx.workTree ? ["core.bare=false"] : []),
    ...(ctx.ignoreFile ? [`core.excludesFile=${ctx.ignoreFile}`] : []),
    ...(ctx.machine ? ["core.trustctime=false", "core.checkStat=minimal"] : []),
  ];
  const as = ctx.user ? ["setpriv", "--reuid", ctx.user, "--regid", ctx.user, "--init-groups", "--"] : [];
  return run([...as, "git", ...settings.flatMap((s) => ["-c", s]), ...args], {
    ...o,
    cwd: ctx.workTree,
    env: {
      ...IDENTITY,
      GIT_DIR: ctx.gitDir,
      GIT_WORK_TREE: ctx.workTree,
      GIT_INDEX_FILE: ctx.index,
      GIT_OBJECT_DIRECTORY: ctx.objects,
      GIT_COMMON_DIR: undefined,
      GIT_NAMESPACE: undefined,
      GIT_PREFIX: undefined,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_PARAMETERS: undefined,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_LITERAL_PATHSPECS: ctx.globs ? undefined : "1",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
}

export async function gitBytes(ctx: GitCtx, args: string[], input?: Uint8Array | string): Promise<Uint8Array> {
  return (await spawnGit(ctx, args, { input })).stdout;
}

export async function git(ctx: GitCtx, args: string[], input?: Uint8Array | string): Promise<string> {
  return Buffer.from(await gitBytes(ctx, args, input))
    .toString()
    .trimEnd();
}

/** The answer, or null when git says no, which is exit code 1 (a ref that isn't there, no merge base). Anything else is an
 * error: read as "no", it once let a new .env through. */
export async function gitMaybe(ctx: GitCtx, args: string[], input?: Uint8Array | string): Promise<string | null> {
  const r = await spawnGit(ctx, args, { input, allowFail: true });
  if (r.code > 1) throw new ProcError(["git", ...args], r.code, r.stderr);
  return r.code === 0 ? Buffer.from(r.stdout).toString().trimEnd() : null;
}

/** NUL-separated output as a list. */
export async function gitList(ctx: GitCtx, args: string[], input?: Uint8Array | string): Promise<string[]> {
  return Buffer.from(await gitBytes(ctx, args, input))
    .toString()
    .split("\0")
    .filter(Boolean);
}

/** Puts what is on disk into the index: tracked files as they are, and new files git doesn't ignore, but for `leaveOut`. */
export async function addAll(ctx: GitCtx, leaveOut?: (news: string[]) => Promise<Set<string>>): Promise<string[]> {
  const [, news] = await Promise.all([
    git(ctx, ["add", "-u"]),
    gitList(ctx, ["ls-files", "-o", "--exclude-standard", "-z"]),
  ]);
  if (news.length === 0) return [];
  const nested = news.filter((f) => f.endsWith("/")); // (a git repo inside this one: git names it and goes no further)
  const out = new Set([...nested, ...((await leaveOut?.(news)) ?? [])]);
  const add = news.filter((f) => !out.has(f));
  if (add.length > 0) await git(ctx, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], add.join("\0"));
  return [...out].sort();
}
