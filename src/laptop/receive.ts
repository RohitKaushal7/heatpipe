import { type FileHandle, lstat, mkdir, open, readFile, readlink, rename, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { gitList, ignores } from "../shared/git.ts";
import { run } from "../shared/proc.ts";
import { looksSecret } from "../shared/secrets.ts";
import { startsSomething } from "../shared/starts.ts";
import type { Returned } from "./run.ts";
import { NO_GIT_ENV, type Snapshot } from "./snapshot.ts";

export type Taking = {
  /** Folders that were sent, in which any change is taken, but for what `refusal` is about. */
  within?: string[];
  /** Globs of what an install puts in the first of them. */
  packages?: string[];
  /** Files in the first of them that are taken in any case. */
  brings?: string[];
  /** Files and folders in the first of them that start something by themselves, besides those that do everywhere. */
  starts?: string[];
  /** Of a folder that was asked for, only what goes by one of these names in it was meant. */
  only?: Map<string, RegExp[]>;
  /** The most that is taken of what nobody asked for by name, in all. */
  maxBytes?: number;
  /** What heatpipe itself wrote last, for any command. */
  wrote?: {
    isOurs(file: string, s: { size: number; mtimeMs: number }): boolean;
    add(file: string, s: { size: number; mtimeMs: number }): void;
  };
};

/** The machine sent something that isn't taken from it. `isMinor`: the rest comes all the same. */
class RefusedError extends Error {
  constructor(
    message: string,
    readonly isMinor = false,
  ) {
    super(message);
  }
}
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
  const parts = new Map<string, { file: string; to: FileHandle }>();
  const skipped = new Set<string>();
  const came: string[] = [];
  const trees = new Map<string, Promise<Map<string, string>>>();
  const rules = new Map<string, ReturnType<typeof ignores>>();

  /** The git id of what was sent of it. */
  const sentAs = async (file: string): Promise<string | undefined> => {
    const from = sent.find((s) => file.startsWith(`${s.root}/`));
    return from && (await treeOf(from)).get(file.slice(from.root.length + 1));
  };
  const treeOf = (from: Snapshot): Promise<Map<string, string>> => {
    const known = trees.get(from.root) ?? blobs(from);
    trees.set(from.root, known);
    return known;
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
    const changed = "was changed on your laptop during the run";
    if (was)
      return was === blobId(s.isSymbolicLink() ? Buffer.from(await readlink(file)) : await readFile(file))
        ? null
        : changed;
    if (s.mtimeMs >= began) return changed;
    return isAsked ? null : "already exists on your laptop and was never sent";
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
      return "can run code on its own";
    if (await sentAs(file)) return null;
    if (looksSecret(own)) return "looks like a secret";
    return (await isIgnored(file)) ? "git ignores" : null;
  };

  const isNamed = (file: string) =>
    asked.some((a) => isIn(file, a) && (o.only?.get(a)?.some((r) => r.test(file.slice(a.length + 1))) ?? true));
  const isBrought = (file: string) => {
    const root = within[0];
    return root !== undefined && isIn(file, root) && brings.some((b) => isIn(file.slice(root.length + 1), b));
  };
  /** Whether something of a folder was sent, or came in this run. Of one that git knows nothing of, all would go along with the next
   * command that names it. */
  const isKnown = async (dir: string, root: string): Promise<boolean> => {
    if (dir === root || came.some((f) => f.startsWith(`${dir}/`))) return true;
    const own = `${dir.slice(root.length + 1)}/`;
    const from = sent.find((s) => s.root === root);
    const tree = from && (await treeOf(from));
    return tree?.keys().some((f) => f.startsWith(own)) ?? false;
  };
  /** What is wrong with where a link leads. The machine may not write there itself either: a command that names the link names
   * what it leads to, and what is named goes along and comes back. */
  const wrongLink = async (f: Returned): Promise<string | null> => {
    const roots = [...sent.map((s) => s.root), ...within];
    const end = await leadsTo([...roots, ...tops], f);
    if (!end) return "somewhere else";
    if (isNamed(end) || isBrought(end)) return null;
    const root = roots.find((r) => end.startsWith(`${r}/`));
    if (!root) return null;
    const there = await lstat(end).catch(() => null);
    const isUnsent = there?.isDirectory()
      ? !(await isKnown(end, root))
      : there && !(await sentAs(end)) && !o.wrote?.isOurs(end, there);
    const why = isUnsent ? "was never sent" : await refusal(end, root);
    return why && `what ${why}`;
  };

  let dropped = false;
  let unasked = 0;
  const write = async (f: Returned): Promise<void> => {
    const refuse = (why: string): never => {
      throw new RefusedError(`the machine sent ${f.path.replaceAll("\0", "?")}, ${why}`);
    };
    const top = isNamed(f.path) ? tops.find((a) => isIn(f.path, a)) : undefined;
    const root = top ?? within.find((w) => f.path.startsWith(`${w}/`));
    if (!root || path.normalize(f.path) !== f.path || f.path.includes("\0")) return refuse("which wasn't requested");
    if (isGit(f.path)) refuse("but heatpipe never writes to .git");
    const isAsked = top !== undefined || isBrought(f.path);
    await refuseLinks(root, f.path, refuse);
    if ((await lstat(f.path).catch(() => null))?.isDirectory()) refuse("but there is a folder with that name");
    const why = isAsked ? null : await refusal(f.path, root);
    if (why) refuse(`which ${why}`);
    if (!top) unasked += f.bytes.length;
    if (unasked > (o.maxBytes ?? Number.POSITIVE_INFINITY))
      refuse("which is more than heatpipe copies back automatically");

    // Under a name that the machine doesn't know, and all of it through the handle that was opened first: by its name, a link
    // that it had put there would be followed.
    const part = parts.get(f.path);
    if (f.kind === "link" && (part || f.more)) return refuse("a link in several parts");
    const wrong = f.kind === "link" ? await wrongLink(f) : null;
    if (wrong)
      throw new RefusedError(`the machine sent ${f.path}, a link to ${wrong}, so heatpipe didn't copy it`, true);
    await mkdir(path.dirname(f.path), { recursive: true });
    const file = part?.file ?? path.join(path.dirname(f.path), `.heatpipe-${crypto.randomUUID().slice(0, 8)}`);
    if (f.kind === "link") {
      await symlink(Buffer.from(f.bytes).toString(), file);
    } else {
      const to = part?.to ?? (await open(file, "wx"));
      parts.set(f.path, { file, to });
      await to.appendFile(f.bytes);
      if (f.more) return;
      await to.chmod(f.mode & 0o777);
      await to.close();
    }
    try {
      const kept = await whyKept(f.path, isAsked);
      const as = kept ? `${f.path}.from-heatpipe` : f.path;
      await rename(file, as);
      parts.delete(f.path);
      came.push(f.path);
      if (kept)
        notes.push(`${f.path} ${kept}, so your version was kept. The one from the run is ${path.basename(as)}.`);
      else o.wrote?.add(f.path, await lstat(f.path));
    } catch (e) {
      await rm(file, { force: true }).catch(() => {});
      throw e;
    }
  };
  const forget = async (file: string) => {
    const part = parts.get(file);
    parts.delete(file);
    await part?.to.close().catch(() => {}); // (it may be closed already)
    if (part) await rm(part.file, { force: true }).catch(() => {});
  };
  const take = async (f: Returned): Promise<void> => {
    if (skipped.has(f.path)) return; // (the rest of one that wasn't taken)
    try {
      await write(f);
    } catch (e) {
      await forget(f.path);
      if (within.length === 0 && !(e instanceof RefusedError && e.isMinor)) throw e;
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
    for (const file of [...parts.keys()]) await forget(file);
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

const steps = (file: string) => file.split("/").filter((p) => p !== "" && p !== ".");
/** Where a link leads, if that is in one of these and not in a .git. */
async function leadsTo(roots: string[], f: Returned): Promise<string | null> {
  const to = Buffer.from(f.bytes).toString();
  // After a name, ".." goes up from wherever that leads, and what isn't there yet may become a link.
  const isPlain = !steps(to).some((p, i, all) => p === ".." && (to.startsWith("/") || (i > 0 && all[i - 1] !== "..")));
  if (!to || to.includes("\0") || !isPlain) return null;
  const [end, ...all] = await Promise.all(
    [to.startsWith("/") ? to : `${path.dirname(f.path)}/${to}`, ...roots].map(whereTo),
  );
  return end && !isGit(to) && !isGit(end) && all.some((r) => r && isIn(end, r)) ? end : null;
}
/** Where a path leads, one step after the other as the system takes them. What isn't there is taken as it is written. */
async function whereTo(file: string): Promise<string | null> {
  let at = "/";
  const rest = steps(file);
  for (let links = 0; rest.length > 0; ) {
    const name = rest.shift()!;
    if (name === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, name);
    const link = await readlink(next).catch(() => null);
    if (link === null) at = next;
    else if (++links > 40) return null;
    else {
      if (link.startsWith("/")) at = "/";
      rest.unshift(...steps(link));
    }
  }
  return at;
}

/** Where git finds the hooks that it starts, if the repo says so and it is in the repo. A folder called "_", as husky and others
 * have, only leads to scripts in the one it is in. */
export async function hooksIn(root: string): Promise<string[]> {
  const ask = ["git", "config", "--type=path", "core.hooksPath"];
  const r = await run(ask, { cwd: root, allowFail: true, env: NO_GIT_ENV });
  const said = Buffer.from(r.stdout).toString().trim();
  if (!said) return [];
  const dir = path.resolve(root, said);
  const own = path.relative(root, path.basename(dir) === "_" ? path.dirname(dir) : dir);
  if (own === "") return dir === root ? GIT_HOOKS : ["_", ...GIT_HOOKS]; // (they lie among the project's own files)
  return own.startsWith("..") ? [] : [own];
}
/** Those that git starts on a person's computer. */
export const GIT_HOOKS = [
  ...["applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg"],
  ...["commit-msg", "post-commit", "pre-rebase", "post-checkout", "post-merge", "pre-push", "pre-auto-gc"],
  ...["post-rewrite", "post-index-change", "reference-transaction", "sendemail-validate", "fsmonitor-watchman"],
];

/** A snapshot's files and their contents' git ids. */
async function blobs(s: Snapshot): Promise<Map<string, string>> {
  const lines = await gitList(s.ctx, ["ls-tree", "-r", "-z", s.tree]);
  return new Map(lines.map((l) => [l.slice(l.indexOf("\t") + 1), l.split(/\s/)[2]!]));
}
const blobId = (b: Uint8Array) => new Bun.CryptoHasher("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
