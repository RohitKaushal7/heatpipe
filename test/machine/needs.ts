import { resolveProject } from "../../src/laptop/config.ts";
import { anyKey } from "../../src/laptop/heavy.ts";
import type { Laptop } from "./laptop.ts";

export const GB = 2 ** 30;
let n = 0;
/** Writes into the record that this script ran three times on a machine, and needed so much. */
export async function needed(
  l: Laptop,
  dir: string,
  script: string,
  gb: number,
  o: { seconds?: number; cores?: number; argv?: string[] } = {},
): Promise<string> {
  const { seconds = 30, cores = 0.1, argv = ["sh", "-c", script] } = o;
  const { key: project } = await resolveProject(dir, l.configDir);
  for (let i = 0; i < 3; i++) {
    const at = Date.now() - 3_600_000 + n++;
    const id = `seed${n}${crypto.randomUUID().slice(0, 4)}`;
    const run = { id, machine: "heatpipe-seeds", project, command: script, pid: 1, pidStart: "1", at };
    l.db().startRun({ ...run, key: anyKey(argv, "") });
    l.db().endRun(id, { code: 0, at: at + seconds * 1000, cpuMs: cores * seconds * 1000, ram: gb * GB });
  }
  return script;
}
