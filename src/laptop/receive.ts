import { chmod, lstat, mkdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { gitList, ignores } from "../shared/git.ts";
import { looksSecret } from "../shared/secrets.ts";
import { startsSomething } from "../shared/starts.ts";
import type { Returned } from "./run.ts";
import type { Snapshot } from "./snapshot.ts";

export type Taking = {
  /** Folders that were sent, in which any change is taken, but for what `refusal` is about. */
  within?: string[];
  /** Globs of what an install puts in the first of them. */
  packages?: string[];
  /** Files in the first of them that are taken in any case. */
  brings?: string[];
  /** Files and folders in the first of them that start something by themselves, besides those that do everywhere. */
  starts?: string[];
  /** What heatpipe itself wrote last, for any command. */
  wrote?: {
    isOurs(file: string, s: { size: number; mtimeMs: number }): boolean;
    add(file: string, s: { size: number; mtimeMs: number }): void;
  };
};

/** The machine sent something that isn't taken from it. */
class RefusedError extends Error {}
const isIn = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);
const isGit = (file: string) => file.split("/").some((p) => p.toLowerCase() === ".git");

/** Writes what a machine sends back. Only at or under the paths that were asked for, never through a link and never into a
 * .git: others can log in to a rented machine, so it doesn't get to choose what is written on the laptop. And never over
 * something that changed here since `began`: that is newer than what the run had. With `within`, what nobody asked for by name
 * is taken too. Then one file that isn't taken, or can't be written, doesn't stop the others: `notes` and `failed` name it. */
export function receiver(asked: string[], sent: Snapshot[], began: number, o: Taking = {}) {
  // Of a folder and something in it, the folder says it all. Two of them would let a link sent for one lead the other astray.
  const tops = asked.filter((a) => !asked.some((b) => a !== b && a.startsWith(`${b}/`)));
  const within = o.within ?? [];
  const notes: string[] = [];
  const failed: string[] = [];
  const parts = new Map<string, string>();
  const skipped = new Set<string>();
  const trees = new Map<string, Promise<Map<string, string>>>();
  const rules = new Map<string, ReturnType<typeof ignores>>();

  /** The git id of what was sent of it. */
  const sentAs = async (file: string): Promise<string | undefined> => {
    const from = sent.find((s) => file.startsWith(`${s.root}/`));
    if (!from) return undefined;
    const known = trees.get(from.root) ?? blobs(from);
    trees.set(from.root, known);
    return (await known).get(file.slice(from.root.length + 1));
  };
  const isIgnored = async (file: string): Promise<boolean> => {
    const from = sent.find((s) => file.startsWith(`${s.root}/`));
    if (!from) return false;
    const git = rules.get(from.root) ?? ignores(from.ctx);
    rules.set(from.root, git);
    return git.has(file.slice(from.root.length + 1));
  };

  /** Why the file that is here has to stay. */
  const whyKept = async (file: string, isAsked: boolean): Promise<string | null> => {
    const s = await lstat(file).catch(() => null);
    // (two commands at once both wrote it: here too, the last one would have won)
    if (!s || o.wrote?.isOurs(file, s)) return null;
    const was = await sentAs(file);
    const changed = "changed here during the run";
    if (was)
      return was === blobId(s.isSymbolicLink() ? Buffer.from(await readlink(file)) : await readFile(file))
        ? null
        : changed;
    if (s.mtimeMs >= began) return changed;
    return isAsked ? null : "is here and was never sent";
  };

  const packages = (o.packages ?? []).map((g) => new Bun.Glob(g));
  const [brings, starts] = [o.brings, o.starts].map((all = []) =>
    all.map((b) => path.normalize(b).replace(/\/+$/, "")),
  ) as [string[], string[]];
  /** Why a change that nobody asked for isn't taken. The machine has left these out already, but it isn't trusted to. */
  const refusal = async (file: string, root: string): Promise<string | null> => {
    const own = file.slice(root.length + 1);
    const names = own.split("/");
    if (names.some((p, n) => p === "node_modules" || packages.some((g) => g.match(names.slice(0, n + 1).join("/")))))
      return "belongs to a package";
    if (startsSomething(own) || (root === within[0] && starts.some((s) => isIn(own, s))))
      return "can start something by itself";
    if (await sentAs(file)) return null;
    if (looksSecret(own)) return "looks like a secret";
    return (await isIgnored(file)) ? "git ignores" : null;
  };

  let dropped = false;
  const write = async (f: Returned): Promise<void> => {
    const refuse = (why: string): never => {
      throw new RefusedError(`the machine sent ${f.path}, ${why}`);
    };
    const top = tops.find((a) => isIn(f.path, a));
    const root = top ?? within.find((w) => f.path.startsWith(`${w}/`));
    if (!root || path.normalize(f.path) !== f.path) return refuse("which you didn't ask for");
    if (isGit(f.path)) refuse("but nothing goes into a .git");
    const isAsked =
      top !== undefined || (root === within[0] && brings.some((b) => isIn(f.path.slice(root.length + 1), b)));
    await refuseLinks(root, f.path, refuse);
    if ((await lstat(f.path).catch(() => null))?.isDirectory()) refuse("but there is a folder");
    const why = isAsked ? null : await refusal(f.path, root);
    if (why) refuse(`which ${why}`);
    if (f.kind === "link" && within.length > 0 && !(await staysIn([...within, ...tops], f)))
      refuse("a link that leads elsewhere");

    await mkdir(path.dirname(f.path), { recursive: true });
    let part = parts.get(f.path);
    if (!part) {
      part = path.join(path.dirname(f.path), `.heatpipe-${crypto.randomUUID().slice(0, 8)}`);
      parts.set(f.path, part);
      if (f.kind === "link") await symlink(Buffer.from(f.bytes).toString(), part);
      else await writeFile(part, f.bytes, { flag: "wx" });
    } else await writeFile(part, f.bytes, { flag: "a" });
    if (f.more) return;
    if (f.kind !== "link") await chmod(part, f.mode & 0o777);
    const kept = await whyKept(f.path, isAsked);
    const to = kept ? `${f.path}.from-heatpipe` : f.path;
    await rename(part, to);
    parts.delete(f.path);
    if (kept) notes.push(`${f.path} ${kept}, so it was kept. The run's version is ${path.basename(to)}.`);
    else o.wrote?.add(f.path, await lstat(f.path));
  };
  const take = async (f: Returned): Promise<void> => {
    if (skipped.has(f.path)) return; // (the rest of one that wasn't taken)
    try {
      await write(f);
    } catch (e) {
      if (within.length === 0) throw e;
      const part = parts.get(f.path);
      parts.delete(f.path);
      if (part) await rm(part, { force: true }).catch(() => {});
      if (f.more) skipped.add(f.path);
      if (e instanceof RefusedError) notes.push(e.message);
      else failed.push(`${f.path} (${(e as Error).message})`);
    }
  };
  let busy: Promise<void> = Promise.resolve();
  const put = (f: Returned): Promise<void> => {
    if (dropped) return Promise.resolve();
    busy = take(f);
    return busy;
  };
  /** Removes what never became whole. Nothing is written after this: what is being written now is waited for, then removed. */
  const drop = async () => {
    dropped = true;
    await busy.catch(() => {});
    for (const git of rules.values()) git.end();
    for (const p of parts.values()) await rm(p, { force: true });
  };
  return { put, notes, failed, drop };
}

/** On the way from `top` to the file there are only folders, as far as there is anything. */
async function refuseLinks(top: string, file: string, refuse: (why: string) => never): Promise<void> {
  if (file === top) return;
  let at = top;
  for (const name of ["", ...path.relative(top, path.dirname(file)).split("/").filter(Boolean)]) {
    at = path.join(at, name);
    const s = await lstat(at).catch(() => null);
    if (s?.isSymbolicLink()) refuse(`but ${at} is a link`);
    if (s && !s.isDirectory()) refuse(`but ${at} is a file`);
  }
}

/** Whether a link leads to somewhere in one of these, also over links that are here, and not into a .git. */
async function staysIn(roots: string[], f: Returned): Promise<boolean> {
  const to = path.resolve(path.dirname(f.path), Buffer.from(f.bytes).toString());
  const inOne = (file: string, all: string[]) => !isGit(file) && all.some((r) => isIn(file, r));
  if (!inOne(to, roots)) return false;
  let there = to;
  for (;;) {
    const real = await realpath(there).catch(() => null);
    if (real) return inOne(real, await Promise.all(roots.map((r) => realpath(r).catch(() => r))));
    there = path.dirname(there);
  }
}

/** A snapshot's files and their contents' git ids. */
async function blobs(s: Snapshot): Promise<Map<string, string>> {
  const lines = await gitList(s.ctx, ["ls-tree", "-r", "-z", s.tree]);
  return new Map(lines.map((l) => [l.slice(l.indexOf("\t") + 1), l.split(/\s/)[2]!]));
}
const blobId = (b: Uint8Array) => new Bun.CryptoHasher("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
