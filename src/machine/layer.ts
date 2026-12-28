import { chown, copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GitCtx } from "../shared/git.ts";
import { run } from "../shared/proc.ts";
import type { BaseInfo, SentFolder } from "../shared/protocol.ts";
import { mountBase, savedIndex } from "./base.ts";
import { HOME, type ProjectDirs } from "./dirs.ts";
import { HP } from "./enter.ts";
import { applyTree, fingerprint, makeRepoView, type Store } from "./store.ts";

const RUNS = path.join(HOME, "runs");

export class MismatchError extends Error {}

export type Layer = { root: string; ms: { apply: number; verify: number } };

/** A folder for one run and everything in it. Named by this process, so that the next one can tell what a killed one left. */
export async function makeRunDir(): Promise<string> {
  const dir = path.join(RUNS, `${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Lets go of a run's folder. Unmounting is quick; deleting is left to a process of its own. */
export async function dropRunDir(dir: string): Promise<void> {
  const mounts = (await Bun.file("/proc/mounts").text())
    .split("\n")
    .map((l) => l.split(" ")[1] ?? "")
    .filter((at) => at.startsWith(`${dir}/`));
  for (const at of mounts.reverse()) await run(["umount", "-l", at], { allowFail: true });
  // --one-file-system: should a mount be left after all, what is under it is not ours to delete.
  await run(["setsid", "-f", "rm", "-rf", "--one-file-system", dir], { allowFail: true });
}

/** Clears up after runners that were killed. */
export async function sweepRuns(): Promise<void> {
  for (const name of await readdir(RUNS).catch(() => [])) {
    const alive = await Bun.file(`/proc/${name.split("-")[0]}/cmdline`)
      .text()
      .catch(() => "");
    if (!alive.includes("runner-")) await dropRunDir(path.join(RUNS, name));
  }
}

/** The laptop's folder in a layer of its own, checked. Tried twice; a command must never start in a copy that differs. */
export async function openLayer(
  p: ProjectDirs,
  store: Store,
  sent: SentFolder,
  base: BaseInfo | null,
  dir: string,
): Promise<Layer> {
  let got = "";
  for (const attempt of [1, 2]) {
    const at = path.join(dir, `${attempt}`);
    const start = performance.now();
    const ctx = await fill(p, store, sent, base, at);
    const applied = performance.now();
    got = await fingerprint(ctx);
    if (got !== sent.tree) continue;
    if (sent.isRepo) {
      await makeRepoView(store, ctx, sent);
      await run(["chown", "-R", "hp:hp", path.join(ctx.workTree!, ".git")]);
    }
    return { root: ctx.workTree!, ms: { apply: applied - start, verify: performance.now() - applied } };
  }
  throw new MismatchError(
    `The machine's copy of ${sent.laptopPath} isn't what's on your laptop (${got.slice(0, 12)}, not ${sent.tree.slice(0, 12)}), so the command didn't start.`,
  );
}

async function fill(
  p: ProjectDirs,
  store: Store,
  sent: SentFolder,
  base: BaseInfo | null,
  at: string,
): Promise<GitCtx> {
  const [upper, work, root, objects] = ["upper", "work", "root", "objects"].map((d) => path.join(at, d)) as [
    string,
    string,
    string,
    string,
  ];
  for (const d of [upper, work, root, path.join(objects, "info")]) await mkdir(d, { recursive: true });
  const ctx: GitCtx = {
    gitDir: store.gitDir,
    workTree: root,
    index: path.join(at, "index"),
    objects,
    ignoreFile: path.join(at, "ignore"),
    machine: true,
    user: "hp",
  };
  const empty = path.join(HOME, "empty");
  await mkdir(empty, { recursive: true });
  const lower = base ? await mountBase(p, base.id) : empty;
  await run(["mount", "-t", "overlay", "overlay", "-o", `lowerdir=${lower},upperdir=${upper},workdir=${work}`, root]);
  await writeFile(ctx.ignoreFile!, sent.ignoreText);
  await writeFile(path.join(objects, "info", "alternates"), `${path.join(store.gitDir, "objects")}\n`);
  if (base) await copyFile(savedIndex(p, base.id), ctx.index!);
  for (const f of [at, root, objects, ...(base ? [ctx.index!] : [])]) await chown(f, HP, HP);
  await applyTree(ctx, base?.tree ?? null, sent.tree);
  return ctx;
}
