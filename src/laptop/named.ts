import { readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { run } from "../shared/proc.ts";
import { looksSecret } from "../shared/secrets.ts";
import { filtersOf } from "./filters.ts";
import { NO_GIT_ENV } from "./snapshot.ts";

export type Named = {
  /** Files and folders in the project, from its root. */
  inside: string[];
  /** Those of them that nobody typed: a link or a list leads there. */
  overLink?: string[];
  /** Folders outside of it that have to go along. */
  folders: string[];
  /** Files that aren't there yet, and folders that get many. */
  outs: string[];
  /** Which names were meant in those. */
  many?: { folder: string; name: RegExp }[];
  /** Why the machine can't have all of it. */
  refused: string | null;
  /** Why a text in a film could come out in another font there. */
  font?: string;
};
export type Where = {
  cwd: string;
  root: string;
  /** Whose contents may go to the account. */
  accountFolders: string[];
  /** Globs of what an install puts there. */
  packages: string[];
  isFfmpeg: boolean;
  /** Whether a file or a link is as heatpipe wrote it, and so as a machine sent it. */
  isOurs?(file: string): Promise<boolean>;
};

const isIn = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);
/** Where it really is, also when it isn't there yet. Null if its folder isn't either. */
async function placeOf(file: string): Promise<{ at: string; isThere: boolean; isFolder: boolean } | null> {
  const s = await stat(file).catch(() => null);
  if (s) return { at: await realpath(file), isThere: true, isFolder: s.isDirectory() };
  const dir = await realpath(path.dirname(file)).catch(() => null);
  const isDir = dir !== null && (await stat(dir)).isDirectory();
  return isDir ? { at: path.join(dir, path.basename(file)), isThere: false, isFolder: false } : null;
}

/** The links on the way to a file, one leading to the next, as the system takes them. */
async function linksTo(file: string): Promise<string[]> {
  const links: string[] = [];
  for (let next: string | null = file; next && links.length < 40; ) {
    let at = "/";
    const parts = next.split("/").filter(Boolean);
    next = null;
    for (const [i, name] of parts.entries()) {
      at = path.join(at, name);
      const to = await readlink(at).catch(() => null);
      if (to === null) continue;
      links.push(at);
      next = path.resolve(path.dirname(at), to, ...parts.slice(i + 1));
      break;
    }
  }
  return links;
}
/** Names that stand for many files, and files that others are written beside. */
const MANY = /%\d*d|[*?]/;
const WITH_OTHERS = /\.(m3u8|mpd)$/i;
function namesFor(base: string): RegExp {
  // (ffmpeg names the pieces of a stream after it, or by these two words)
  if (WITH_OTHERS.test(base))
    return new RegExp(`^(${RegExp.escape(base.replace(WITH_OTHERS, ""))}.*|init.*|chunk-.*)$`);
  const parts = base.split(/(%\d*d|[*?])/).map((p, i) => {
    if (i % 2 === 0) return p === "" ? "" : RegExp.escape(p);
    return p === "*" ? "[^/]*" : p === "?" ? "[^/]" : "\\d+";
  });
  return new RegExp(`^${parts.join("")}$`);
}

/** What a command names of the laptop's files. When in doubt whether a word is a path, it isn't: then it has to be there by
 * itself, as what git knows is. */
export async function whatItNames(argv: string[], o: Where): Promise<Named> {
  const named: Named = { inside: [], folders: [], outs: [], refused: null };
  const refuse = (why: string) => {
    named.refused ??= why;
  };
  const add = (list: string[], one: string) => void (list.includes(one) || list.push(one));
  const written = new Set<string>();
  const addInside = (own: string, isOverLink: boolean) => {
    add(named.inside, own);
    if (!isOverLink) written.add(own);
    const over = [...(named.overLink ?? []), ...(isOverLink ? [own] : [])].filter((f) => !written.has(f));
    if (over.length > 0) named.overLink = [...new Set(over)];
    else delete named.overLink;
  };
  const packages = o.packages.map((g) => new Bun.Glob(g));
  const isPackage = (file: string) =>
    file
      .split("/")
      .some((part, i, all) => part === "node_modules" || packages.some((g) => g.match(all.slice(0, i + 1).join("/"))));

  /** Whoever controls a machine may have chosen where it leads. */
  const isFromMachine = async (file: string): Promise<boolean> => {
    if (!(await o.isOurs?.(file))) return false;
    refuse(
      `${isIn(file, o.root) ? path.relative(o.root, file) : file} came from a machine, so heatpipe doesn't send what it points to`,
    );
    return true;
  };
  /** `as`: what is known about it from where it stands. `isTyped`: it wasn't a list that named it. */
  async function take(word: string, as: "in" | "out" | null, isTyped = true): Promise<void> {
    if (!word || word === "-" || word === "/dev/null" || /^[a-z][a-z0-9+.-]*:\/\//i.test(word)) return;
    if (as === "out" && (MANY.test(word) || WITH_OTHERS.test(word))) return takeMany(word);
    const file = path.resolve(o.cwd, word);
    const s = await stat(file).catch(() => null);
    if (/^\/(dev|proc)\//.test(file) || (s && !s.isFile() && !s.isDirectory()))
      return refuse(`${word} isn't a file that heatpipe can send`); // (as what a shell gives for <(…))
    const p = await placeOf(file);
    if (!p) return as === "out" ? refuse(`the folder for ${word} doesn't exist`) : undefined;
    const looksLikeOne = word.includes("/") || /\.[a-z]\w{0,5}$/i.test(word);
    if (!p.isThere && as !== "out" && (!looksLikeOne || /[*?{[]/.test(word))) return;
    const isOut = as === "out" || !p.isThere;
    if (p.at === o.root) return;
    const all = await linksTo(file);
    for (const link of all) if (await isFromMachine(link)) return;
    // (git may ignore them, and the command goes by their names)
    const inIt = all.filter((l) => isIn(l, o.root) && l !== o.root).map((l) => path.relative(o.root, l));
    const links = inIt.filter((l) => !isPackage(l));
    for (const [i, link] of links.entries()) addInside(link, i > 0 || !isTyped);
    if (isIn(p.at, o.root)) {
      const own = path.relative(o.root, p.at);
      if (isPackage(own)) return;
      if (isOut) return add(named.outs, p.at);
      if (looksSecret(own) && !(await isTracked(o.root, own)))
        return refuse(`${own} looks like a secret, and heatpipe never sends those`);
      return addInside(own, links.length > 0 || !isTyped);
    }
    const folder = p.isFolder ? p.at : path.dirname(p.at);
    const isListed = o.accountFolders.some((f) => isIn(folder, f));
    if (isListed && !isIn(o.root, folder)) {
      add(named.folders, folder);
      if (isOut) add(named.outs, p.at);
    } else if (isOut && isIn(p.at, "/tmp")) add(named.outs, p.at);
    else
      refuse(
        isListed
          ? `${word} is in a folder that also contains the project itself`
          : `${word} is outside the project, and the account doesn't list its folder`,
      );
  }

  /** Of an output that becomes many files, all that is new in its folder comes back. */
  async function takeMany(word: string): Promise<void> {
    const folder = path.dirname(path.resolve(o.cwd, word));
    const p = await placeOf(folder);
    if (!p?.isFolder || MANY.test(folder)) return refuse(`the folder for ${word} doesn't exist`);
    for (const link of await linksTo(folder)) if (await isFromMachine(link)) return;
    if (p.at === o.root) return; // (what git doesn't ignore comes back by itself)
    const back = () => {
      add(named.outs, p.at);
      named.many = [...(named.many ?? []), { folder: p.at, name: namesFor(path.basename(word)) }];
    };
    if (isIn(p.at, o.root)) return back();
    if (p.at === "/tmp") return refuse(`${word} creates many files in /tmp, where other files are too`);
    if (isIn(p.at, "/tmp") && !o.accountFolders.some((f) => isIn(p.at, f))) return back();
    await take(folder, "in");
  }

  const words = argv.slice(1);
  if (o.isFfmpeg)
    await takeFfmpeg(words, o.cwd, {
      ...{ take, refuse, isFromMachine },
      font(why) {
        named.font ??= why;
      },
    });
  else
    for (const word of words) {
      const value = word.match(/^-[^=]*=(.*)$/s)?.[1];
      if (value !== undefined) await take(value, null);
      else if (!word.startsWith("-")) await take(word, null);
    }
  // Of a folder and one in it, the outer has both.
  named.folders = named.folders.filter((f) => !named.folders.some((g) => f !== g && isIn(f, g)));
  return named;
}

type Taker = {
  take(word: string, as: "in" | "out" | null, isTyped?: boolean): Promise<void>;
  refuse(why: string): void;
  isFromMachine(file: string): Promise<boolean>;
  font(why: string): void;
};
const GRAPH = /^-(vf|af|lavfi|filter(_complex)?(:.*)?)$/;
const GRAPH_FILE = /^-(\/(vf|af|lavfi|filter(_complex)?(:.*)?)|filter(_complex)?_script(:.*)?)$/;
/** Options of filters that name a file to write. */
const WRITTEN = ["stats_file", "log_path", "result"];

async function takeFfmpeg(words: string[], cwd: string, t: Taker): Promise<void> {
  const at = (file: string) => path.resolve(cwd, file);
  const isFile = async (file: string) => (await stat(at(file)).catch(() => null))?.isFile() ?? false;
  const textOf = (file: string) => readFile(at(file), "utf8").catch(() => "");
  const last = words.length - 1;
  for (const [i, word] of words.entries()) {
    const before = words[i - 1] ?? "";
    const own = words.slice(words.lastIndexOf("-i", i - 2) + 1, i); // (what is said for this input alone)
    const format = own[own.lastIndexOf("-f") + 1];
    if (before === "-i" && format === "lavfi") await takeGraph(word, t, isFile);
    else if (before === "-i") {
      if (word.startsWith("concat:")) for (const f of word.slice("concat:".length).split("|")) await t.take(f, "in");
      else if (/%\d*d|[*?]/.test(word))
        await t.take(path.dirname(word), "in"); // (a sequence of pictures)
      else await t.take(word, "in");
      if (/\.svg$/i.test(word) && /<text\b/.test(await textOf(word)))
        t.font(`${word} contains text, and the machine may use a different font for it`);
      if (format === "concat" && !(await t.isFromMachine(at(word))))
        for (const [, quoted, bare] of (await textOf(word)).matchAll(/^\s*file\s+(?:'([^']*)'|(\S+))/gm))
          await t.take(path.resolve(cwd, path.dirname(word), quoted ?? bare ?? ""), "in", false);
    } else if (GRAPH.test(before)) await takeGraph(word, t, isFile);
    else if (GRAPH_FILE.test(before)) {
      await t.take(word, "in");
      if (!(await t.isFromMachine(at(word)))) await takeGraph(await textOf(word), t, isFile);
    } else if (i === last) {
      // One that is there and that git ignores isn't on the machine: there it would be written without a word.
      const isKept = !MANY.test(word) && !words.includes("-y") && (await isFile(word));
      if (isKept) t.refuse(`${word} already exists, and ffmpeg asks before replacing it`);
      else await t.take(word, "out");
    } else if (!word.startsWith("-") && !word.includes("="))
      await t.take(word, /%\d*d/.test(word) || WITH_OTHERS.test(word) ? "out" : null);
  }
}

/** The files that a graph names, and whether it draws a text in a font that only its name says. */
async function takeGraph(graph: string, t: Taker, isFile: (file: string) => Promise<boolean>): Promise<void> {
  for (const { name, options } of filtersOf(graph)) {
    for (const [key, value] of options)
      if (WRITTEN.includes(key ?? "")) await t.take(value, "out");
      else if (key?.startsWith("/") || key === "fontsdir" || (await isFile(value))) await t.take(value, "in");
    const isOff = (key: string) => options.some(([k, v]) => k === key && v === "0");
    const fontfile = options.find(([k], i) => k === "fontfile" || (k === null && i === 0))?.[1];
    const isDrawn = name === "drawtext" && !(fontfile && (await isFile(fontfile)));
    if (isDrawn) t.font("drawtext has no fontfile, and the machine may use a different font");
    else if (/^(subtitles|ass)$/.test(name) || (name === "showcqt" && !isOff("axis")))
      t.font(`${name} looks up fonts by name, and the machine may have different ones`);
  }
}

async function isTracked(root: string, file: string): Promise<boolean> {
  const r = await run(["git", "ls-files", "--error-unmatch", "--", file], {
    cwd: root,
    allowFail: true,
    env: NO_GIT_ENV,
  });
  return r.code === 0;
}

/** What git ignores in the project, but for what comes there in another way or was thought of: a command could miss it there. */
export async function ignoredBut(
  root: string,
  o: { packages: string[]; kept: string[]; needs: string[]; brings: string[] },
): Promise<string[]> {
  const ask = ["git", "ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"];
  const r = await run(ask, { cwd: root, allowFail: true, env: NO_GIT_ENV });
  if (r.code !== 0) return [];
  const bare = (f: string) => path.normalize(f).replace(/\/+$/, "");
  const packages = o.packages.map((g) => new Bun.Glob(g));
  const own = [...o.kept, ...o.needs, ...o.brings].filter((f) => !/^[~/]/.test(f)).map(bare);
  return Buffer.from(r.stdout)
    .toString()
    .split("\0")
    .filter(Boolean)
    .filter((f) => {
      const name = bare(f);
      return (
        !own.some((k) => isIn(name, k)) &&
        !packages.some((g) => g.match(name)) &&
        path.basename(name) !== "node_modules"
      );
    })
    .sort();
}
