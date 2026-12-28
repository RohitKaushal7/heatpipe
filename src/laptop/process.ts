import { readFileSync } from "node:fs";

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
