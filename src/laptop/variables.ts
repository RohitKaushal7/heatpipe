import { fstatSync, readFileSync, type Stats, statSync } from "node:fs";

/** What shells, git, mise and heatpipe change by themselves, and what comes with a tool that has a version of its own there. */
const THEIRS =
  /^(PATH|PWD|OLDPWD|SHLVL|_|LINES|COLUMNS|TERM|TERM_PROGRAM.*|GIT_.*|_*MISE_.*|HEATPIPE.*|HUSKY.*|GOROOT|GOBIN|GOPATH|CARGO_HOME|RUSTUP_(HOME|TOOLCHAIN)|VIRTUAL_ENV)$/;

/** As hook.sh notes a variable: with its value if that is short, or else only its length. Values may be secrets. */
const note = (name: string, value: string) => (value.length <= 3 ? `${name}=${value}` : `${name}:${value.length}`);

/** The names of variables that were set, changed or taken away for this command. `known` is what hook.sh noted before it. */
export function setForIt(env: Record<string, string | undefined>, known: string | undefined): string[] {
  const before = new Set((known ?? "").split(" ").filter(Boolean));
  const has = (name: string, value: string) => before.has(note(name, value).replace(/\s/g, "_"));
  const now = Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !THEIRS.test(e[0]));
  const set = now.filter(([name, value]) => !has(name, value)).map(([name]) => name);
  const gone = [...before].map((b) => b.replace(/[:=].*$/, "")).filter((n) => !THEIRS.test(n) && env[n] === undefined);
  return [...new Set([...set, ...gone])].sort();
}

/** The first process of the session: the shell in a terminal, or the one that an agent started for this call. */
function leader(): string | null {
  try {
    const stat = readFileSync("/proc/self/stat", "utf8");
    // The name in brackets may hold anything. After it: the state, the parent, the group, the session.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3] ?? null;
  } catch {
    return null;
  }
}

/** Whether the command was given something to read: a file, or a pipe that isn't what all commands of an agent have. */
export function inputOf(): "none" | "given" {
  let own: Stats;
  try {
    own = fstatSync(0);
  } catch {
    return "none"; // (closed)
  }
  if (own.isFile()) return "given";
  if (!own.isFIFO()) return "none";
  try {
    const first = statSync(`/proc/${leader()}/fd/0`);
    return first.dev === own.dev && first.ino === own.ino ? "none" : "given";
  } catch {
    return "given";
  }
}
