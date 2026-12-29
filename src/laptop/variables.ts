import { fstatSync, readFileSync, readlinkSync, type Stats, statSync } from "node:fs";

/** Goes along with every run, since what programs print, sort and date depends on it. None of them is ever a secret. By the second
 * line many tools see that an agent reads what they print, and print less. */
const WITH_EACH = new RegExp(
  `^(${[
    "TZ|LANG|LC_\\w+|TERM|COLUMNS|LINES|CI|NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE|COLORTERM",
    "CLAUDECODE|AI_AGENT|AGENT|CODEX_CI|CODEX_SANDBOX|CODEX_THREAD_ID|GEMINI_CLI|OPENCODE|CURSOR_AGENT",
  ].join("|")})$`,
);
/** What shells, git, mise and heatpipe change by themselves, and what comes with a tool that has a version of its own there. */
const THEIRS =
  /^(PATH|IFS|PWD|OLDPWD|SHLVL|_|TERM_PROGRAM.*|GIT_.*|_*MISE_.*|HEATPIPE.*|heatpipe_.*|HUSKY.*|GOROOT|GOBIN|GOPATH|CARGO_HOME|RUSTUP_(HOME|TOOLCHAIN)|VIRTUAL_ENV)$/;
/** What agents add for all the commands they start, by whole names or by beginnings that nothing else has: with OTEL_ or MCP_ also
 * begins what a person sets for a test. One that isn't here keeps commands on the laptop, and is named. */
const AGENTS = new RegExp(
  `^(${[
    "CLAUDE_CODE_(SESSION|CHILD|MESSAGING|SDK|MCP|TASK|ENABLE|SSE|PERSONS|STARTER)_\\w+|CLAUDE_CODE_(ENTRYPOINT|EXECPATH)",
    "CLAUDE_(EFFORT|PID|AGENT_SDK_VERSION|ENV_FILE|PROJECT_DIR|CONFIG_DIR)|OMARCHY_AGENT_CLAUDE_HOME",
    "MCP_CONNECTION_NONBLOCKING|OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE|COREPACK_ENABLE_AUTO_PIN",
    "NoDefaultCurrentDirectoryInExePath|DISABLE_(INSTALLATION_CHECKS|UPDATES|AUTOUPDATER)|(GH_)?PAGER",
    "CODEX_SANDBOX_NETWORK_DISABLED|CODEX_MANAGED_BY_\\w+|OPENCODE_(PID|BIN_PATH|SERVER)|GEMINI_CLI_NO_RELAUNCH",
    "T3CODE_(CLI_PATH|DESKTOP_HOST_SCOPE|THREAD_ID)",
  ].join("|")})$`,
);

/** As hook.sh notes a variable: with its value if that is short, or else only its length. Values may be secrets. A shell counts
 * characters or, where no language is set, bytes. */
const notes = (name: string, value: string): string[] => {
  const lengths = new Set([[...value].length, value.length, Buffer.byteLength(value)]);
  return [...lengths].map((n) => (n <= 3 ? `${name}=${value.replace(/\s/g, "_")}` : `${name}:${n}`));
};

/** The names of variables that were set, changed or taken away for this command. `known` is what hook.sh noted before it. */
export function setForIt(env: Record<string, string | undefined>, known: string | undefined): string[] {
  const before = new Set((known ?? "").split(" ").filter(Boolean));
  const has = (name: string, value: string) => notes(name, value).some((n) => before.has(n));
  // (bash hands functions on under names that no variable can have)
  const isOne = (name: string) => /^\w+$/.test(name) && ![WITH_EACH, THEIRS, AGENTS].some((r) => r.test(name));
  const now = Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && isOne(e[0]));
  const set = now.filter(([name, value]) => !has(name, value)).map(([name]) => name);
  const gone = [...before].map((b) => b.replace(/[:=].*$/, "")).filter((n) => isOne(n) && env[n] === undefined);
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

/** Whether the command was given something to read: a file, or a pipe or a socket that isn't what all commands of an agent have. */
export function inputOf(): "none" | "given" {
  let own: Stats;
  try {
    own = fstatSync(0);
  } catch {
    return "none"; // (closed)
  }
  if (own.isFile()) return "given";
  if (!own.isFIFO() && !own.isSocket()) return "none";
  try {
    const first = statSync(`/proc/${leader()}/fd/0`);
    return first.dev === own.dev && first.ino === own.ino ? "none" : "given";
  } catch {
    return "given";
  }
}

/** The laptop's time zone, language and wishes about colors. */
export function placeAndLanguage(env: Record<string, string | undefined>): Record<string, string> {
  // (a language that is set to nothing counts as one that isn't set)
  const set = Object.entries(env).filter(
    (e): e is [string, string] =>
      WITH_EACH.test(e[0]) && e[1] !== undefined && (e[1] !== "" || !/^L(ANG|C_)/.test(e[0])),
  );
  const zone = () => {
    try {
      // (by the name the system has for it: others know some zones by names that a small system lacks)
      return readlinkSync("/etc/localtime").split("/zoneinfo/")[1];
    } catch {
      return undefined;
    }
  };
  return { TZ: zone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone, ...Object.fromEntries(set) };
}
