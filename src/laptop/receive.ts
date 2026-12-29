import { chmod, lstat, mkdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { gitList } from "../shared/git.ts";
import { startsSomething } from "../shared/starts.ts";
import type { Returned } from "./run.ts";
import type { Snapshot } from "./snapshot.ts";

export type Taking = {
  /** Folders that were sent, in which any change is taken, but for what starts something by itself and for packages. */
  within?: string[];
  /** Globs of what an install puts in the first of them. */
  packages?: string[];
  /** Files in the first of them that are taken in any case. */
  brings?: string[];
  /** What heatpipe itself wrote last, for any command. */
  wrote?: {
    isOurs(file: string, s: { size: number; mtimeMs: number }): boolean;
    add(file: string, s: { size: number; mtimeMs: number }): void;
  };
};

/** Writes what a machine sends back. Only at or under the paths that were asked for, never through a link and never into a
 * .git: others can log in to a rented machine, so it doesn't get to choose what is written on the laptop. And never over
 * something that changed here since `began`: that is newer than what the run had. */
export function receiver(asked: string[], sent: Snapshot[], began: number, o: Taking = {}) {
  // Of a folder and something in it, the folder says it all. Two of them would let a link sent for one lead the other astray.
  const tops = asked.filter((a) => !asked.some((b) => a !== b && a.startsWith(`${b}/`)));
  const notes: string[] = [];
  const parts = new Map<string, string>();
  const trees = new Map<string, Promise<Map<string, string>>>();

  /** Whether the file here is no longer what the run started from. */
  const isNewer = async (file: string): Promise<boolean> => {
    const s = await lstat(file).catch(() => null);
    // (two commands at once both wrote it: here too, the last one would have won)
    if (!s || o.wrote?.isOurs(file, s)) return false;
    const from = sent.find((o) => file.startsWith(`${o.root}/`));
    if (from) {
      const known = trees.get(from.root) ?? blobs(from);
      trees.set(from.root, known);
      const was = (await known).get(file.slice(from.root.length + 1));
      if (was) return was !== blobId(s.isSymbolicLink() ? Buffer.from(await readlink(file)) : await readFile(file));
    }
    return s.mtimeMs >= began;
  };

  const packages = (o.packages ?? []).map((g) => new Bun.Glob(g));
  const brings = (o.brings ?? []).map((b) => path.normalize(b).replace(/\/+$/, ""));
  /** The folder in which this change is taken. The machine has left these out already, but it isn't trusted to. */
  const takenIn = (file: string): string | undefined =>
    (o.within ?? []).find((root, i) => {
      if (!file.startsWith(`${root}/`)) return false;
      const own = file.slice(root.length + 1);
      if (i === 0 && brings.some((b) => own === b || own.startsWith(`${b}/`))) return true;
      const parts = own.split("/");
      const isPackage = parts.some(
        (p, n) => p === "node_modules" || packages.some((g) => g.match(parts.slice(0, n + 1).join("/"))),
      );
      return !isPackage && !startsSomething(own);
    });

  let dropped = false;
  const write = async (f: Returned): Promise<void> => {
    const top = tops.find((a) => f.path === a || f.path.startsWith(`${a}/`)) ?? takenIn(f.path);
    if (!top || path.normalize(f.path) !== f.path)
      throw new Error(`the machine sent ${f.path}, which you didn't ask for`);
    if (f.path.split("/").some((p) => p.toLowerCase() === ".git"))
      throw new Error(`the machine sent ${f.path}, but nothing goes into a .git`);
    await makeFolders(top, f.path);
    const there = await lstat(f.path).catch(() => null);
    if (there?.isDirectory()) throw new Error(`the machine sent a file for ${f.path}, but there is a folder`);

    let part = parts.get(f.path);
    if (!part) {
      part = path.join(path.dirname(f.path), `.heatpipe-${crypto.randomUUID().slice(0, 8)}`);
      if (f.kind === "link") await symlink(Buffer.from(f.bytes).toString(), part);
      else await writeFile(part, f.bytes, { flag: "wx" });
      parts.set(f.path, part);
    } else await writeFile(part, f.bytes, { flag: "a" });
    if (f.more) return;
    parts.delete(f.path);
    if (f.kind !== "link") await chmod(part, f.mode & 0o777);
    if (!(await isNewer(f.path))) {
      await rename(part, f.path);
      return o.wrote?.add(f.path, await lstat(f.path));
    }
    const beside = `${f.path}.from-heatpipe`;
    await rename(part, beside);
    notes.push(`${f.path} changed here during the run, so it was kept. The run's version is ${path.basename(beside)}.`);
  };
  let busy: Promise<void> = Promise.resolve();
  const put = (f: Returned): Promise<void> => {
    if (dropped) return Promise.resolve();
    busy = write(f);
    return busy;
  };
  /** Removes what never became whole. Nothing is written after this: what is being written now is waited for, then removed. */
  const drop = async () => {
    dropped = true;
    await busy.catch(() => {});
    for (const p of parts.values()) await rm(p, { force: true });
  };
  return { put, notes, drop };
}

async function makeFolders(top: string, file: string): Promise<void> {
  if (file === top) {
    await mkdir(path.dirname(file), { recursive: true });
    return;
  }
  let at = top;
  for (const name of ["", ...path.relative(top, path.dirname(file)).split("/").filter(Boolean)]) {
    at = path.join(at, name);
    const s = await lstat(at).catch(() => null);
    if (s?.isSymbolicLink()) throw new Error(`the machine sent ${file}, but ${at} is a link`);
    if (s && !s.isDirectory()) throw new Error(`the machine sent ${file}, but ${at} is a file`);
    if (!s) await mkdir(at, { recursive: true });
  }
}

/** A snapshot's files and their contents' git ids. */
async function blobs(s: Snapshot): Promise<Map<string, string>> {
  const lines = await gitList(s.ctx, ["ls-tree", "-r", "-z", s.tree]);
  return new Map(lines.map((l) => [l.slice(l.indexOf("\t") + 1), l.split(/\s/)[2]!]));
}
const blobId = (b: Uint8Array) => new Bun.CryptoHasher("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
