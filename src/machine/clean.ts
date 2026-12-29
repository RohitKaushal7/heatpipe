import { readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { run } from "../shared/proc.ts";
import { times } from "../shared/times.ts";

// On a machine of one's own nothing is deleted with the machine, so what nobody uses any more has to go by itself. A project's older
// bases go whenever a new one is built (base.ts); this is about whole projects.

const markOf = (dir: string) => path.join(dir, "used-at");
/** Notes that a project was used, in its folder on the machine. */
export const markUsed = (dir: string, now = Date.now()): Promise<void> => writeFile(markOf(dir), `${now}\n`);

/** Every project that nothing has used for 30 days. */
export async function findUnused(projects: string, now = Date.now()): Promise<string[]> {
  const old: string[] = [];
  for (const key of await readdir(projects).catch(() => [])) {
    if (key.startsWith(".")) continue;
    const dir = path.join(projects, key);
    const is = await stat(dir);
    if (!is.isDirectory()) continue;
    const text = await Bun.file(markOf(dir))
      .text()
      .catch(() => "");
    if (now - (Number.parseInt(text, 10) || is.mtimeMs) >= times().unused) old.push(key);
  }
  return old;
}
/** Removes a project with all it has here. Nothing of it may be running. */
export async function dropProject(projects: string, key: string): Promise<void> {
  for (const at of [path.join("/run/heatpipe/kept", key), path.join("/run/heatpipe/bases", key)]) {
    const mounts = (await Bun.file("/proc/mounts").text())
      .split("\n")
      .map((l) => l.split(" ")[1] ?? "")
      .filter((m) => m.startsWith(`${at}/`));
    for (const m of mounts.reverse()) await run(["umount", "-l", m], { allowFail: true });
    await run(["rm", "-rf", "--one-file-system", at], { allowFail: true });
  }
  // By another name first, so that one that is only half deleted is no project any more: its store would name commits it hasn't got.
  const gone = path.join(projects, `${GONE}${key}-${crypto.randomUUID().slice(0, 8)}`);
  await rename(path.join(projects, key), gone);
  await sweep(gone);
}
const GONE = ".gone-";
// --one-file-system: should something be mounted still, what it shows isn't to be deleted.
const sweep = (dir: string) => run(["rm", "-rf", "--one-file-system", dir]);
/** Finishes what was interrupted. */
export async function sweepGone(projects: string): Promise<void> {
  const all = await readdir(projects).catch(() => []);
  for (const name of all.filter((n) => n.startsWith(GONE))) await sweep(path.join(projects, name));
}
