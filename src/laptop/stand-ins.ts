import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { openDb } from "./db.ts";
import { plainForm, wordsOf } from "./heavy.ts";
import hook from "./hook.sh" with { type: "text" };
import { configDir, offFile, shareDir, stateRoot } from "./places.ts";
import standIn from "./stand-in.sh" with { type: "text" };
import { ownCommand } from "./version.ts";

// Small programs named pnpm, node, ffmpeg and so on, in a folder that comes first in PATH. Each looks for a word of the projects'
// rules in what it was called with, hands the command to heatpipe if there is one, and otherwise starts the real program.

/** These start others, so every rule needs them. */
const STARTERS = ["mise", "pnpm", "npm", "npx", "yarn", "bun", "bunx", "node"];

export type Places = {
  configDir: string;
  share: string;
  state: string;
  /** How heatpipe is started. */
  program: string[];
  /** It is the one that `heatpipe` starts, and not one from a folder with its source that may be gone tomorrow. */
  isInstalled?: boolean;
  /** Where the real programs are. */
  path: string;
};
async function usual(): Promise<Places> {
  const [first, ...rest] = ownCommand() as [string, ...string[]];
  // By the link that was installed, which stays the same through an update.
  const link = Bun.which("heatpipe");
  const isIt = link !== null && (await realpath(link)) === (await realpath(first));
  const program = [isIt ? link : first, ...rest];
  const at = { configDir: configDir(), share: shareDir(), state: stateRoot(), path: process.env.PATH ?? "" };
  return { ...at, program, isInstalled: isIt };
}
const folderOf = (p: Places) => path.join(p.share, "stand-ins");
const inDouble = (text: string) => text.replace(/["$`\\]/g, "\\$&");
const inSingle = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** The rules in one configuration. Null if there is a mistake in it, which is for whoever uses that project to hear of. */
async function rulesIn(file: string): Promise<string[] | null> {
  const text = await readFile(file, "utf8").catch(() => "");
  try {
    const { route } = Bun.TOML.parse(text) as { route?: Record<string, unknown> };
    const lists = [route?.commands, route?.renders].filter(Array.isArray).flat();
    return lists.filter((r): r is string => typeof r === "string");
  } catch {
    return null;
  }
}
/** What was written last: a hash of all it depends on, the repos' own configurations, each file's rules, and which heatpipe it
 * starts. */
type Made = { of: string; carried: string[]; rules?: Record<string, string[]>; program?: string[] };

/** Writes the stand-ins and the hook if a configuration has changed since. `carried`: a repo's own configuration, to be looked at
 * from now on as well. Only once somebody has switched routing on: that is what `force` is for. True if anything was written. */
export async function refresh(at?: Places, o: { force?: boolean; carried?: string } = {}): Promise<boolean> {
  const p = at ?? (await usual());
  const mark = path.join(p.share, "made.json");
  const made = (await Bun.file(mark)
    .json()
    .catch(() => null)) as Made | null;
  if (!made && !o.force) return false;
  if (!o.force && !p.isInstalled && made?.program && !Bun.deepEquals(made.program, p.program)) return false;
  const carried = [...new Set([...(made?.carried ?? []), ...(o.carried ? [o.carried] : [])])];
  const own = path.join(p.configDir, "projects");
  const names = (await readdir(own).catch(() => [])).filter((f) => f.endsWith(".toml")).sort();
  const files = [...names.map((f) => path.join(own, f)), ...carried];
  const times = await Promise.all(files.map(async (f) => (await stat(f).catch(() => null))?.mtimeMs ?? 0));
  const of = Bun.hash(JSON.stringify([files, times, p.program, hook, standIn])).toString(16);
  if (made?.of === of && !o.force) return false;

  // (one that somebody is just editing keeps the rules it had)
  const each = await Promise.all(files.map(async (f) => [f, (await rulesIn(f)) ?? made?.rules?.[f] ?? []] as const));
  const rules = each.flatMap(([, own]) => own);
  const words = wordsOf(rules).map((w) => `*${inSingle(w)}*`);
  const folder = folderOf(p);
  await mkdir(folder, { recursive: true });
  const real = p.path
    .split(":")
    .filter((d) => d !== folder)
    .join(":");
  const programs = rules.map((r) => plainForm(r.split(/\s+/).filter(Boolean))[0] ?? "");
  const wanted = [...STARTERS, ...programs].filter((n) => /^[\w.+-]+$/.test(n) && Bun.which(n, { PATH: real }));
  // None is ever removed: a shell that is open remembers where a program was, and wouldn't look for it elsewhere.
  const all = new Set([...wanted, ...(await readdir(folder))]);
  const [first, ...more] = p.program.filter((w) => path.isAbsolute(w)).map(inSingle);
  const isThere = [`[ -x ${first} ]`, ...more.map((w) => `[ -e ${w} ]`)].join(" && ");
  const fill = (text: string, name = "") =>
    text
      .replaceAll("@DIR@", inDouble(folder))
      .replaceAll("@SHARE@", inDouble(p.share))
      .replaceAll("@IS_THERE@", isThere)
      .replaceAll("@HEATPIPE@", p.program.map(inSingle).join(" "))
      .replaceAll("@WORDS@", words.join(" | ") || "''")
      .replaceAll("@NAME@", name);
  // Each one whole or not at all: a shell may be about to start it.
  const put = async (file: string, text: string, mode: number) => {
    const part = path.join(p.share, `part.${crypto.randomUUID().slice(0, 8)}`);
    await writeFile(part, text);
    await chmod(part, mode);
    await rename(part, file);
  };
  for (const name of all) await put(path.join(folder, name), fill(standIn, name), 0o755);
  await put(path.join(p.share, "hook.sh"), fill(hook), 0o644);
  await put(
    mark,
    JSON.stringify({ of, carried, rules: Object.fromEntries(each), program: p.program } satisfies Made),
    0o644,
  );
  return true;
}

/** Whether anybody has ever switched it on. */
export const isSetUp = (share = shareDir()): Promise<boolean> => Bun.file(path.join(share, "made.json")).exists();
export const isOff = (share = shareDir()): Promise<boolean> => Bun.file(offFile(share)).exists();
/** For the whole laptop, and at once: the stand-ins, the commands and the daemon look each time. */
export async function turn(on: boolean, at?: Places): Promise<void> {
  const p = at ?? (await usual());
  if ((await isOff(p.share)) !== on) return;
  if (on) await rm(offFile(p.share), { force: true });
  else {
    await mkdir(p.share, { recursive: true });
    await writeFile(offFile(p.share), "heatpipe on turns it on again\n");
  }
  openDb(p.state).routingIs(on);
}
