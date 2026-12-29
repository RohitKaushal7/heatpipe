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

/** Read instead of any .gitattributes, so that files go in and out byte for byte: a command has to see the line endings that
 * are on the laptop's disk, not what git would store. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function commandFor(ctx: GitCtx, args: string[]): { cmd: string[]; cwd?: string; env: RunOptions["env"] } {
  const settings = [
    "core.fsmonitor=false",
    "core.untrackedCache=false",
    "core.quotePath=false",
    "gc.auto=0",
    "core.splitIndex=false",
    "core.hooksPath=/dev/null",
    "core.autocrlf=false",
    "core.attributesFile=/dev/null",
    ...(ctx.workTree ? ["core.bare=false"] : []),
    ...(ctx.ignoreFile ? [`core.excludesFile=${ctx.ignoreFile}`] : []),
    ...(ctx.machine ? ["core.trustctime=false", "core.checkStat=minimal"] : []),
  ];
  const as = ctx.user ? ["setpriv", "--reuid", ctx.user, "--regid", ctx.user, "--init-groups", "--"] : [];
  return {
    cmd: [...as, "git", ...settings.flatMap((s) => ["-c", s]), ...args],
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
      GIT_ATTR_SOURCE: EMPTY_TREE,
      GIT_LITERAL_PATHSPECS: ctx.globs ? undefined : "1",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  };
}
function spawnGit(ctx: GitCtx, args: string[], o: Pick<RunOptions, "input" | "allowFail">) {
  const { cmd, ...where } = commandFor(ctx, args);
  return run(cmd, { ...o, ...where });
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

/** Asks one git, which stays, about one path after the other: whether the ignore rules of a work tree are about it. The path may
 * not be there, but what leads to it can't be a link. Throws once git can't say. */
export function ignores(ctx: GitCtx): { has(file: string): Promise<boolean>; end(): void } {
  let asked: { ask(file: string): Promise<boolean>; end(): void } | null = null;
  const start = () => {
    const { cmd, cwd, env } = commandFor({ ...ctx, globs: true }, [
      ...["check-ignore", "--no-index", "--verbose", "--non-matching", "-z", "--stdin"],
    ]);
    const proc = Bun.spawn(cmd, {
      ...{ cwd, env: { ...process.env, ...env } },
      ...{ stdin: "pipe", stdout: "pipe", stderr: "ignore" },
    });
    const reader = proc.stdout.getReader();
    let held = Buffer.alloc(0);
    const next = async (): Promise<string> => {
      for (;;) {
        const at = held.indexOf(0);
        if (at >= 0) {
          const word = held.toString("utf8", 0, at);
          held = held.subarray(at + 1);
          return word;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("git doesn't say what it ignores");
        held = Buffer.concat([held, value]);
      }
    };
    return {
      async ask(file: string) {
        proc.stdin.write(`./${file}\0`);
        await proc.stdin.flush();
        // Which file has the rule, its line, the rule itself, and the path. All but the last are empty when there is none.
        const [, , rule] = [await next(), await next(), await next(), await next()];
        return rule !== "" && !rule!.startsWith("!");
      },
      end: () => proc.kill(),
    };
  };
  return {
    has(file) {
      asked ??= start();
      return asked.ask(file);
    },
    end: () => asked?.end(),
  };
}

/** Puts what is on disk into the index: tracked files as they are, and of the new files that git doesn't ignore, those that
 * `choose` returns (all of them without it). */
export async function addAll(ctx: GitCtx, choose?: (news: string[]) => Promise<string[]>): Promise<void> {
  const [, found] = await Promise.all([addTracked(ctx), listNew(ctx)]);
  // (a path that ends in / is a git repo inside this one: git names it and goes no further)
  const add = choose ? await choose(found) : found.filter((f) => !f.endsWith("/"));
  // --remove: a file that was there a moment ago, as an editor's half-saved one, may be gone again.
  if (add.length > 0)
    await git(ctx, ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], add.join("\0"));
}

const listNew = (ctx: GitCtx) => gitList(ctx, ["ls-files", "-o", "--exclude-standard", "-z"]);

async function addTracked(ctx: GitCtx): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      await git(ctx, ["add", "-u"]);
      return;
    } catch (e) {
      if (tries === 5) throw e; // (a file changed under it; the next look sees it whole)
    }
  }
}
