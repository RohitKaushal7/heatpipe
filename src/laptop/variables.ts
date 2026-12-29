import { fstatSync, readFileSync, readlinkSync, type Stats, statSync } from "node:fs";
import { isAsked, WITH_EACH } from "./known-variables.ts";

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
  const now = Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && isAsked(e[0]));
  const set = now.filter(([name, value]) => !has(name, value)).map(([name]) => name);
  const gone = [...before].map((b) => b.replace(/[:=].*$/, "")).filter((n) => isAsked(n) && env[n] === undefined);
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
