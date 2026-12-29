import { readFileSync, readlinkSync } from "node:fs";

/** When a process started, as a text that only it has, or null if it is gone. A number alone says little: they are used again. */
export function processStart(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The name in brackets may hold anything, so count from the last bracket: the state, and 19 further on the start.
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return rest[0] === "Z" || rest[0] === "X" ? null : rest[19]!;
    } catch {
      return null;
    }
  }
  const r = Bun.spawnSync(["ps", "-o", "stat=,lstart=", "-p", `${pid}`]);
  const said = r.stdout.toString().trim();
  return said && !said.startsWith("Z") ? said.replace(/^\S+\s+/, "") : null;
}

/** Process numbers mean something only within one sandbox (on Linux, a process namespace): which one this process is in. */
const sandbox = () => {
  try {
    return readlinkSync("/proc/self/ns/pid").replace(/\D/g, "");
  } catch {
    return "";
  }
};

/** What to remember a process by: its start, and the sandbox its number is from. Null if it is gone. */
export function identity(pid: number): string | null {
  const start = processStart(pid);
  return start && `${start}@${sandbox()}`;
}
/** What has become of a process that was remembered so. */
export function whereIs(pid: number, remembered: string): "running" | "gone" | "elsewhere" {
  const [, from] = remembered.split("@");
  if (from !== undefined && from !== sandbox()) return "elsewhere";
  return identity(pid)?.split("@")[0] === remembered.split("@")[0] ? "running" : "gone";
}

type Waiting = { run: string | null; need: { who: { pid: number; start: string } } };
/** Whether this command, which is connected to the daemon, waits for this run. A new daemon hears which run it is only when the
 * machine has answered, and has to know before that that nobody left it. */
export const waitsFor = (c: Waiting, r: { id: string; pid: number; pidStart: string }): boolean =>
  c.run === null ? c.need.who.pid === r.pid && c.need.who.start === r.pidStart : c.run === r.id;
