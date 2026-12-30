import { access, appendFile, constants, mkdir, open, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { run } from "../shared/proc.ts";
import type { BaseSpec, ToolVersions } from "../shared/protocol.ts";
import { type CloudName, readSize } from "./cloud.ts";
import { HERE_UNDER } from "./decide.ts";
import { NO_GIT_ENV } from "./snapshot.ts";
import { isVersion, TOOLS } from "./versions.ts";

/** Whose work may go where. */
type Allowed = { name: string; owners: string[]; folders: string[] };
/** A machine of somebody's own, which heatpipe uses through a container. */
export type HandAccount = Allowed & {
  /** Its name in their SSH configuration. */
  host: string;
  sshConfig?: string;
  /** What the container may use of it, in GB. Without it, what it may now. */
  memory?: number;
  cpus?: number;
};
/** A cloud account in which heatpipe makes machines and deletes them. */
export type CloudAccount = Allowed & {
  cloud: CloudName;
  region: string;
  size: string;
  /** In GB, where a disk of any size can be had. */
  disk?: number;
  /** Dollars. */
  monthlyLimit: number;
  idleMinutes: number;
  maxRunHours: number;
  /** How many machines there may be at once, after how many minutes of waiting another one is worth it, and after how many without use that
   * one goes. Missing where nothing is said: see moreOf. */
  maxMachines?: number;
  extraAfter?: number;
  extraIdleMinutes?: number;
};
/** An account's settings for more than one machine. Nearly always one is enough, and waiting a while is cheaper than a second. */
export const moreOf = ({ maxMachines = 1, extraAfter = 5, extraIdleMinutes = 2 }: CloudAccount) => ({
  ...{ maxMachines, extraAfter, extraIdleMinutes },
});
export type Account = HandAccount | CloudAccount;
export const isCloud = (a: Account): a is CloudAccount => "cloud" in a;
export type ProjectConfig = {
  name: string;
  /** New files that aren't sent, as in .gitignore. */
  exclude: string[];
  /** Names of environment variables that are passed on. */
  env: string[];
  /** The branch a base is made of. */
  branch: string;
  base: BaseSpec | null;
  tools: ToolsConfig | null;
  route: RouteConfig | null;
  /** Where all this is written, if anywhere. */
  file: string | null;
};
/** Which commands go to the machine by themselves, and what for. */
export type RouteConfig = {
  /** As one would type them. */
  commands: string[];
  /** The same for what makes films, which has to have the laptop's own ffmpeg. */
  renders: string[];
  /** Files in the project that git ignores and these commands read. */
  needs: string[];
  /** Files in the project that git ignores and these commands write, and that are wanted back. */
  brings: string[];
  /** In ms. With no machine up, what took less than this last time runs on the laptop. */
  hereUnder: number;
  /** In ms. What is known to take less than this runs on the laptop also when a machine is up: small ones are slower there. */
  alwaysHereUnder: number;
  /** In bytes: what a command names and the machine lacks. With more, it runs on the laptop. */
  maxSend: number;
};
/** What is installed for a project beside what every machine has. */
export type ToolsConfig = {
  /** Each version in a folder of its own. What the project's own files state goes before these. */
  versions: ToolVersions;
  /** Ubuntu's packages, shared by all projects of a machine. */
  apt: string[];
  /** The text of a script for anything else. It runs as root. */
  script: string | null;
};
export type Resolved = {
  key: string;
  /** Where it goes first. */
  account: Account;
  /** Where else it may go, when that one doesn't answer. */
  others: Account[];
  project: ProjectConfig;
  origin: string | null;
  /** The repo's folder, or the folder itself without one. */
  root: string;
};

export class NoAccountError extends Error {}

type Table = Record<string, unknown>;
const expand = (p: string) => (p === "~" || p.startsWith("~/") ? path.join(homedir(), p.slice(1)) : p);

async function readToml(file: string): Promise<Table | null> {
  const f = Bun.file(file);
  if (!(await f.exists())) return null;
  try {
    return Bun.TOML.parse(await f.text()) as Table;
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
}

/** heatpipe's config.toml. What is wrong with `waiting_costs` concerns nothing but the suggestions of `heatpipe status`: a line that
 * can't be read, as `waiting_costs = 0,20`, is passed over. */
async function readConfig(file: string): Promise<Table | null> {
  try {
    return await readToml(file);
  } catch (e) {
    try {
      return parseConfig(await Bun.file(file).text());
    } catch {
      throw e;
    }
  }
}

const parseConfig = (text: string): Table =>
  Bun.TOML.parse(text.replace(/^[ \t]*waiting_costs[ \t]*=.*$/gm, "")) as Table;

/** Reads a table's settings and names any it doesn't know, which is usually a typo. */
function reader(t: Table, where: string, known: string[]) {
  const odd = Object.keys(t).find((k) => !known.includes(k));
  if (odd) throw new Error(`${where}: "${odd}" isn't a setting. Available settings: ${known.join(", ")}`);
  return {
    text(k: string): string | undefined {
      const v = t[k];
      if (v !== undefined && typeof v !== "string") throw new Error(`${where}: ${k} should be a string`);
      return v;
    },
    /** A number between these two, both included. */
    number(k: string, least: number, most: number): number | undefined {
      const v = t[k];
      if (v !== undefined && (typeof v !== "number" || !(v >= least && v <= most)))
        throw new Error(`${where}: ${k} should be a number from ${least} to ${most}`);
      return v as number | undefined;
    },
    list(k: string): string[] {
      const v = t[k] ?? [];
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
        throw new Error(`${where}: ${k} should be a list of strings`);
      return v as string[];
    },
  };
}

/** What isn't about an account. `keepOutput`: the end of what a run prints is kept on the laptop for a week. */
export async function readSettings(configDir: string): Promise<{ keepOutput: boolean }> {
  const file = path.join(configDir, "config.toml");
  const { keep_output = true } = (await readConfig(file)) ?? {};
  if (typeof keep_output !== "boolean") throw new Error(`${file}: keep_output should be true or false`);
  return { keepOutput: keep_output };
}
/** What a minute of waiting is worth, in dollars. Only the suggestions of `heatpipe status` go by it, so a mistake here stops
 * nothing else. */
export async function readWaitingCosts(configDir: string): Promise<number> {
  const file = path.join(configDir, "config.toml");
  const all = await readConfig(file);
  const isRead = await readToml(file).then(
    () => true,
    () => false,
  );
  const { waiting_costs = 0.2, accounts = {} } = all ?? {};
  const isBelow = Object.values(accounts as Record<string, Table>).some((t) => t.waiting_costs !== undefined);
  // (at the end of the file it is one of the last account's settings)
  if (all?.waiting_costs === undefined && isBelow) throw new Error(`${file}: waiting_costs belongs above [accounts]`);
  if (isRead && typeof waiting_costs === "number" && waiting_costs >= 0 && waiting_costs <= 10) return waiting_costs;
  throw new Error(`${file}: waiting_costs should be dollars, from 0 to 10`);
}

/** Not what ssh would take for an option: one of those runs programs. */
export const isHost = (name: string): boolean => /^[^-\s]\S*$/.test(name);

export async function readAccounts(configDir: string): Promise<Account[]> {
  const file = path.join(configDir, "config.toml");
  const accounts = ((await readConfig(file))?.accounts ?? {}) as Record<string, Table>;
  return Promise.all(
    Object.entries(accounts).map(async ([name, { waiting_costs: _, ...t }]) => {
      const where = `${file}, accounts.${name}`;
      const both = ["owners", "folders"];
      if (t.host !== undefined && t.cloud !== undefined)
        throw new Error(
          `${where} has both host and cloud. Use host for your own machine, or cloud to let heatpipe create machines.`,
        );
      if (t.host === undefined && t.cloud === undefined)
        throw new Error(
          `${where} needs a host = "…" or a cloud = "digitalocean" or "oracle". heatpipe init sets one up.`,
        );
      const hand = t.host !== undefined;
      const r = reader(
        t,
        where,
        hand
          ? ["host", "ssh_config", "memory", "cpus", ...both]
          : [
              ...["cloud", "region", "size", "disk", "monthly_limit", "idle_minutes", "max_run_hours"],
              ...["max_machines", "extra_after", "extra_idle_minutes", ...both],
            ],
      );
      const folders = r.list("folders").map(expand);
      const allowed: Allowed = {
        name,
        owners: r.list("owners").map((o) => o.toLowerCase()),
        folders: await Promise.all(folders.map((f) => realpath(f).catch(() => f))),
      };
      if (hand) {
        const host = r.text("host")!;
        if (!isHost(host)) throw new Error(`${where}: "${host}" isn't a valid machine name`);
        const [sshConfig, memory, cpus] = [
          r.text("ssh_config"),
          r.number("memory", 1, 100_000),
          r.number("cpus", 1, 10_000),
        ];
        if (cpus !== undefined && !Number.isInteger(cpus)) throw new Error(`${where}: cpus should be a whole number`);
        return {
          ...{ ...allowed, host },
          ...(sshConfig ? { sshConfig: expand(sshConfig) } : {}),
          ...(memory === undefined ? {} : { memory }),
          ...(cpus === undefined ? {} : { cpus }),
        };
      }
      const cloud = r.text("cloud");
      if (cloud !== "digitalocean" && cloud !== "oracle")
        throw new Error(`${where}: heatpipe doesn't support "${cloud}" yet, only "digitalocean" and "oracle"`);
      const need = (k: string) => r.text(k) ?? raise(`${where}: ${k} is missing`);
      const [size, disk] = [need("size"), r.number("disk", 50, 1000)];
      if (cloud === "digitalocean" && disk !== undefined)
        throw new Error(`${where}: disk is only for Oracle Cloud. At DigitalOcean each size has its own disk.`);
      if (cloud === "oracle" && !readSize(size))
        throw new Error(
          `${where}: "${size}" isn't a size at Oracle Cloud. They look like e5-16-32: 16 CPUs and 32 GB.`,
        );
      const more = {
        maxMachines: r.number("max_machines", 1, 20),
        extraAfter: r.number("extra_after", 1, 600),
        extraIdleMinutes: r.number("extra_idle_minutes", 1, 600),
      };
      if (!Number.isInteger(more.maxMachines ?? 1)) throw new Error(`${where}: max_machines should be a whole number`);
      return {
        ...allowed,
        cloud,
        region: need("region"),
        size,
        ...(disk === undefined ? {} : { disk }),
        monthlyLimit: r.number("monthly_limit", 1, 1_000_000) ?? 50,
        idleMinutes: r.number("idle_minutes", 1, 600) ?? 10,
        maxRunHours: r.number("max_run_hours", 0.1, 22) ?? 6, // (a machine takes one for an hour, and doesn't get older than a day)
        ...Object.fromEntries(Object.entries(more).filter(([, v]) => v !== undefined)),
      };
    }),
  );
}
/** Adds an account at the end of config.toml, and changes nothing of what is there. */
export const addAccount = (configDir: string, a: CloudAccount): Promise<void> =>
  alone(configDir, async () => {
    if ((await readAccounts(configDir)).some((x) => x.name === a.name))
      throw new Error(
        `An account "${a.name}" has been added in the meantime. Run heatpipe init again to continue with it.`,
      );
    await appendAccount(configDir, a);
  });
async function appendAccount(configDir: string, a: CloudAccount): Promise<void> {
  const file = path.join(configDir, "config.toml");
  const before = (await Bun.file(file).exists()) ? await Bun.file(file).text() : START;
  const block = [
    `[accounts.${keyOf(a.name)}]`,
    `cloud = "${a.cloud}"`,
    ...listsOf(a),
    `region = "${a.region}"`,
    `size = "${a.size}"`,
    ...(a.disk === undefined ? [] : [`disk = ${a.disk}   # GB`]),
    `monthly_limit = ${a.monthlyLimit}   # dollars. When it is reached, no new machine is started`,
    `idle_minutes = ${a.idleMinutes}   # the machine is deleted after this many idle minutes`,
    `max_run_hours = ${a.maxRunHours}`,
  ].join("\n");
  const text = `${before === "" || before.endsWith("\n") ? "" : "\n"}\n${block}\n`;
  if (await Bun.file(file).exists())
    await appendFile(file, text); // (it may be a link into someone's dotfiles)
  else await writeFile(file, before + text);
}
/** Writes a machine of somebody's own into the configuration. Before the first cloud: accounts are tried from the top, and a cloud always
 * has a machine. */
export const addOwnAccount = (configDir: string, a: HandAccount): Promise<void> =>
  alone(configDir, async () => writeFile(path.join(configDir, "config.toml"), await withOwnAccount(configDir, a)));
/** What the configuration says with that in it. Throws if it can't be written, so that it can be asked before anything is done. */
export async function withOwnAccount(configDir: string, a: HandAccount): Promise<string> {
  const all = await readAccounts(configDir);
  if (all.some((x) => x.name === a.name)) throw new Error(`There is already an account "${a.name}".`);
  const file = path.join(configDir, "config.toml");
  const exists = await Bun.file(file).exists();
  if (exists) await access(file, constants.W_OK);
  const text = exists ? await Bun.file(file).text() : START;
  const block = [
    ...[`[accounts.${keyOf(a.name)}]`, `host = ${JSON.stringify(a.host)}`, ...listsOf(a)],
    ...(a.memory === undefined ? [] : [`memory = ${a.memory}   # GB`]),
    ...(a.cpus === undefined ? [] : [`cpus = ${a.cpus}`]),
  ].join("\n");
  const cloud = all.find(isCloud);
  const at = cloud ? startOf(text, cloud.name) : -1;
  const now =
    at === -1
      ? `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}\n${block}\n`
      : `${text.slice(0, at)}${block}\n\n${text.slice(at)}`;
  // It is somebody's own file: rather an error now than one that can't be read, or in which this comes too late to be of use.
  const names = Object.keys((parseConfig(now).accounts ?? {}) as Table);
  if (cloud && names.indexOf(a.name) > names.indexOf(cloud.name))
    throw new Error(
      `Add this to ${file} yourself, above the account "${cloud.name}", and run heatpipe init again:\n\n${block}\n`,
    );
  return now;
}
const START = "# heatpipe: the accounts that commands can run in, and whose projects may use them.\n";
const keyOf = (name: string) => (/^[\w-]+$/.test(name) ? name : JSON.stringify(name));
const listsOf = (a: Allowed) =>
  (["owners", "folders"] as const)
    .filter((k) => a[k].length > 0)
    .map((k) => `${k} = [${a[k].map((x) => JSON.stringify(x)).join(", ")}]`);
/** Where an account's block begins, or -1. */
const headOf = (text: string, account: string) =>
  text.search(
    new RegExp(`^[ \\t]*\\[[ \\t]*accounts[ \\t]*\\.[ \\t]*(["']?)${RegExp.escape(account)}\\1[ \\t]*\\]`, "m"),
  );
/** The same with the comment right above it, which is about that account. */
function startOf(text: string, account: string): number {
  let at = headOf(text, account);
  while (at > 0) {
    const before = text.lastIndexOf("\n", at - 2) + 1;
    if (!/^[ \t]*#/.test(text.slice(before, at))) break;
    at = before;
  }
  return at;
}
/** Changes the size in the block that addAccount wrote. False if it doesn't look like that any more. */
export async function changeSize(configDir: string, account: string, from: string, to: string): Promise<boolean> {
  const file = path.join(configDir, "config.toml");
  const text = await Bun.file(file).text();
  const head = headOf(text, account);
  if (head === -1) return false;
  const next = text.slice(head + 1).search(/^\[/m);
  const end = next === -1 ? text.length : head + 1 + next;
  const block = text.slice(head, end);
  const line = `size = "${from}"`;
  if (block.split(line).length !== 2) return false;
  await writeFile(file, text.slice(0, head) + block.replace(line, `size = "${to}"`) + text.slice(end));
  return true;
}
function raise(message: string): never {
  throw new Error(message);
}

/** "github.com/owner/repo" from any way of writing a git address. */
export function normalizeOrigin(url: string): string {
  return url
    .trim()
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
    .replace(/^([^/:]+):\d+\//, "$1/")
    .replace(/(\.git)?\/*$/, "")
    .toLowerCase();
}

async function ask(cwd: string, ...cmd: string[]): Promise<string | null> {
  const r = await run(cmd, { cwd, allowFail: true, env: NO_GIT_ENV });
  return r.code === 0 ? Buffer.from(r.stdout).toString().trim() || null : null;
}

export type Place = { root: string; origin: string | null };
export async function placeOf(dir: string): Promise<Place> {
  const top = await ask(dir, "git", "rev-parse", "--show-toplevel");
  const url = top && (await ask(dir, "git", "config", "remote.origin.url"));
  return { root: top ?? (await realpath(dir)), origin: url ? normalizeOrigin(url) : null };
}

/** A repo or a folder that a person allowed by `heatpipe allow`, one at a time. In a file of its own, so that heatpipe never rewrites
 * what a person wrote. */
export type AllowedOne = { account: string } & ({ repo: string } | { folder: string });
export const allowedFile = (configDir: string) => path.join(configDir, "allowed.json");
export async function readAllowed(configDir: string): Promise<AllowedOne[]> {
  const f = Bun.file(allowedFile(configDir));
  if (!(await f.exists())) return [];
  const all = await f.json().catch(() => null);
  const fits = (a: Record<string, unknown> | null) =>
    typeof a?.account === "string" && (typeof a.repo === "string") !== (typeof a.folder === "string");
  if (!Array.isArray(all) || !all.every(fits))
    throw new Error(
      `${allowedFile(configDir)} isn't in the format that heatpipe wrote. Fix it, or delete it and run heatpipe allow again.`,
    );
  return all;
}
export const addAllowed = (configDir: string, one: AllowedOne): Promise<void> =>
  alone(configDir, async () => {
    // (the last word about a project counts, and is the only one)
    const same = (a: AllowedOne) =>
      "repo" in a ? "repo" in one && a.repo === one.repo : "folder" in one && a.folder === one.folder;
    const all = [...(await readAllowed(configDir)).filter((a) => !same(a)), one];
    await writeFile(allowedFile(configDir), `[\n${all.map((a) => `  ${JSON.stringify(a)}`).join(",\n")}\n]\n`);
  });

/** Reads and writes in the configuration's folder with no other heatpipe in between. */
async function alone<T>(configDir: string, work: () => Promise<T>): Promise<T> {
  await mkdir(configDir, { recursive: true });
  const lock = path.join(configDir, ".lock");
  for (;;) {
    const mine = await open(lock, "wx").catch((e) => {
      if (e.code !== "EEXIST") throw e;
      return null;
    });
    if (mine) {
      await mine.close();
      break;
    }
    const at = (await stat(lock).catch(() => null))?.mtimeMs;
    if (at !== undefined && Math.abs(Date.now() - at) > 10_000) await rm(lock, { force: true }); // (whoever had it was killed)
    await Bun.sleep(20);
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

/** All accounts a project may use, in the order they are written. A repo with an origin goes by its owner alone, or by a permission of
 * its own: a listed folder may hold other people's repos too. */
async function accountsFor(place: Place, accounts: Account[], configDir: string): Promise<Account[]> {
  const file = path.join(configDir, "config.toml");
  if (accounts.length === 0)
    throw new NoAccountError(
      `No machine is set up yet. A person can set up a cloud account or their own machine by running heatpipe init in a terminal. It writes ${file}.`,
    );
  const names = accounts.map((a) => `[accounts.${a.name}]`).join(" or ");
  const allowed = (await readAllowed(configDir)).find((a) =>
    "repo" in a ? a.repo === place.origin : !place.origin && a.folder === place.root,
  );
  const its = allowed && accounts.find((a) => a.name === allowed.account);
  if (its) return [its]; // (that one was named, and no other)
  if (place.origin) {
    const owner = place.origin.split("/")[1] ?? place.origin;
    const all = accounts.filter((a) => a.owners.includes(owner));
    if (all.length > 0) return all;
    throw new NoAccountError(
      `${place.root} belongs to "${owner}", and no account lists that owner. A person can allow this one repo with heatpipe allow, or all of the owner's repos by adding this under ${names} in ${file}:\nowners = ["${owner}"]`,
    );
  }
  const all = accounts.filter((a) => a.folders.some((f) => place.root === f || place.root.startsWith(`${f}/`)));
  if (all.length > 0) return all;
  throw new NoAccountError(
    `No account lists ${place.root}. A person can allow it with heatpipe allow, or by adding it or a folder above it under ${names} in ${file}:\nfolders = ["${place.root}"]`,
  );
}

async function readTools(t: Table, where: string): Promise<ToolsConfig> {
  const r = reader(t, `${where}, tools`, [...TOOLS, "apt", "script"]);
  const versions: ToolVersions = {};
  for (const tool of TOOLS) {
    const version = r.text(tool);
    if (version === undefined) continue;
    if (!isVersion(version)) throw new Error(`${where}, tools: ${tool} = "${version}" isn't a version`);
    versions[tool] = version;
  }
  const apt = r.list("apt");
  const odd = apt.find((p) => !/^[a-z0-9][a-z0-9+.:-]*$/.test(p));
  if (odd) throw new Error(`${where}, tools: "${odd}" isn't a valid Ubuntu package name`);
  const less = apt.find((p) => p.endsWith("-")); // (to apt that means: remove it)
  if (less) throw new Error(`${where}, tools: "${less}" would remove a package, and heatpipe only installs them`);
  const name = r.text("script");
  const file = name && path.resolve(path.dirname(where), expand(name));
  if (file && !(await Bun.file(file).exists())) throw new Error(`${where}, tools: there is no script ${file}`);
  return { versions, apt, script: file ? await Bun.file(file).text() : null };
}

function readRoute(t: Table, where: string): RouteConfig {
  const r = reader(t, where, ["commands", "renders", "needs", "brings", "here_under", "always_here_under", "max_send"]);
  const inProject = (k: string) => {
    const all = r.list(k).map((f) => path.normalize(f));
    const far = all.find((f) => path.isAbsolute(f) || f.split("/").includes("..") || f === "." || f === "./");
    if (far) throw new Error(`${where}: ${k} contains "${far}", but only files and folders in the project are allowed`);
    return all;
  };
  return {
    ...{
      commands: r.list("commands"),
      renders: r.list("renders"),
      needs: inProject("needs"),
      brings: inProject("brings"),
    },
    hereUnder: (r.number("here_under", 0, 1_000_000) ?? HERE_UNDER / 1000) * 1000,
    alwaysHereUnder: (r.number("always_here_under", 0, 1_000_000) ?? 5) * 1000,
    maxSend: (r.number("max_send", 0, 1_000_000) ?? 10) * 1_000_000,
  };
}

/** Whether a kept folder is where runs may write anyway. Anywhere else it would lie over what belongs to the system. */
const isPlaceOfRuns = (kept: string) =>
  !kept.split("/").includes("..") && (/^(~|\/tmp)\/+[^/]/.test(kept) || !/^[~/]/.test(kept));

/** A repo's own file can ask for less than yours: it comes with the code, whoever wrote that. */
function refuseCarried(t: Table, file: string, mine: string): void {
  const script = (t.tools as Table | undefined)?.script !== undefined;
  const needs = (t.route as Table | undefined)?.needs !== undefined;
  const kept = (t.base as Table | undefined)?.kept;
  const outside = Array.isArray(kept) ? kept.find((k) => typeof k === "string" && !isPlaceOfRuns(k)) : undefined;
  const what =
    t.env !== undefined
      ? "env, which passes on variables from your environment,"
      : needs
        ? "needs, which sends files that git ignores,"
        : script
          ? "a script, which runs as root,"
          : outside !== undefined
            ? `kept = "${outside}", which is outside the project, the home folder and /tmp,`
            : null;
  if (what) throw new Error(`${file} sets ${what} but only your own configuration may do that. Move it to ${mine}.`);
}

async function readProject(t: Table, where: string, name: string): Promise<ProjectConfig> {
  const r = reader(t, where, ["repo", "folder", "name", "exclude", "env", "branch", "base", "tools", "route"]);
  let base: BaseSpec | null = null;
  if (t.base) {
    const b = reader(t.base as Table, `${where}, base`, ["install", "warm", "packages", "kept", "deps"]);
    base = {
      install: b.text("install"),
      warm: b.text("warm"),
      packages: b.list("packages"),
      kept: b.list("kept"),
      deps: b.list("deps"),
    };
  }
  return {
    name: r.text("name") ?? name,
    exclude: r.list("exclude"),
    env: r.list("env"),
    branch: r.text("branch") ?? "main",
    base,
    tools: t.tools ? await readTools(t.tools as Table, where) : null,
    route: t.route ? readRoute(t.route as Table, `${where}, route`) : null,
    file: where || null,
  };
}

const safeName = (s: string) => s.replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "") || "folder";

/** What tells a project from others, in the record and on machines. */
const projectKey = (name: string, { origin, root }: Place) => {
  const id = new Bun.CryptoHasher("sha256")
    .update(origin ?? root)
    .digest("hex")
    .slice(0, 8);
  return `${name}-${id}`;
};
/** What a project's own file is for. Null if it doesn't say. */
function placeIn(t: Table): Place | null {
  if (typeof t.repo === "string") return { root: "", origin: normalizeOrigin(t.repo) };
  return typeof t.folder === "string" ? { root: path.resolve(expand(t.folder)), origin: null } : null;
}
const plainNameOf = (place: Place) => safeName(path.basename(place.origin ?? place.root));
/** What a repo's own file says, if it asks for nothing that only yours may. */
function readCarried(t: Table, file: string, place: Place, configDir: string): Promise<ProjectConfig> {
  const name = plainNameOf(place);
  const mine = `${path.join(configDir, "projects", `${name}.toml`)}${place.origin ? "" : `, with folder = "${place.root}"`}`;
  refuseCarried(t, file, mine);
  return readProject(t, file, name);
}

export async function resolveProject(dir: string, configDir: string): Promise<Resolved> {
  const place = await placeOf(dir);
  const [account, ...others] = await accountsFor(place, await readAccounts(configDir), configDir);
  let project = await readProject({}, "", plainNameOf(place));
  const carried = path.join(place.root, "heatpipe.toml");
  const own = await readToml(carried);
  const dirOfProjects = path.join(configDir, "projects");
  for (const f of (await readdir(dirOfProjects).catch(() => [])).filter((f) => f.endsWith(".toml"))) {
    const file = path.join(dirOfProjects, f);
    const t = await readToml(file);
    const isIts = place.origin
      ? normalizeOrigin(`${t?.repo ?? ""}`) === place.origin
      : typeof t?.folder === "string" && path.resolve(expand(t.folder)) === place.root;
    if (t && isIts) project = await readProject(t, file, path.basename(f, ".toml"));
  }
  // Your own configuration counts alone. So what a repo asks for in vain can be allowed there.
  if (own && !project.file) project = await readCarried(own, carried, place, configDir);
  project.name = safeName(project.name);
  const key = projectKey(project.name, place);
  return { key, account: account!, others, project, origin: place.origin, root: place.root };
}

/** Where a command can end up, of the accounts its project may use. What comes after a cloud never gets one: a cloud makes a machine if
 * there is none. */
export function upToCloud(all: Account[]): Account[] {
  const cloud = all.findIndex(isCloud);
  return cloud === -1 ? all : all.slice(0, cloud + 1);
}

/** A project as it is written down, for someone who wants to see them all. */
export type Listed = {
  name: string;
  /** As the record has it. Null if the file doesn't say what it is for. */
  key: string | null;
  /** Where it is written. */
  file: string;
  /** Its repo or its folder. The folder is "" where only the repo is known. */
  place: Place | null;
  project: ProjectConfig | null;
  /** The accounts it may go to, in the order they are tried. */
  accounts: string[];
  /** The name of its script: the configuration has its text. */
  script: string | null;
  /** Why it can't be used as it is written. */
  mistake: string | null;
};
/** All projects with a configuration: yours by name, then those that bring their own. `known`: the folders each project was run in, the
 * last one first. What is wrong with one of them is said of it alone. */
export async function listProjects(configDir: string, known: Map<string, Place[]> = new Map()): Promise<Listed[]> {
  const accounts = await readAccounts(configDir).catch(() => []); // (what is wrong there isn't the projects' fault)
  const listed = async (file: string, carriedBy: Place | null): Promise<Listed> => {
    const its: Listed = {
      ...{ name: carriedBy ? plainNameOf(carriedBy) : path.basename(file, ".toml"), key: null, file },
      ...{ place: carriedBy, project: null, accounts: [], script: null, mistake: null },
    };
    try {
      const t = (await readToml(file)) ?? {};
      its.place ??= placeIn(t);
      if (!its.place) throw new Error("it names neither a repo nor a folder, so nothing uses it");
      const { script } = (t.tools ?? {}) as Table;
      if (typeof script === "string") its.script = script;
      if (typeof t.name === "string") its.name = t.name;
      its.name = safeName(its.name);
      its.key = projectKey(its.name, its.place);
      its.accounts = await accountsFor(its.place, accounts, configDir).then(
        (all) => upToCloud(all).map((a) => a.name),
        (e) => {
          if (!(e instanceof NoAccountError)) throw e;
          return [];
        },
      );
      its.project = await (carriedBy
        ? readCarried(t, file, carriedBy, configDir)
        : readProject(t, file, path.basename(file, ".toml")));
    } catch (e) {
      its.mistake = (e as Error).message.replace(file, "").replace(/^[\s,:]+/, "");
    }
    return its;
  };
  const dir = path.join(configDir, "projects");
  // (as resolveProject goes through them: of two files for one repo it uses the last)
  const names = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".toml"));
  const mine = await Promise.all(names.map((f) => listed(path.join(dir, f), null)));
  const whatFor = (p: Place | null) => p && (p.origin ?? p.root);
  for (const [i, p] of mine.entries()) {
    const used = p.place && mine.findLast((x) => whatFor(x.place) === whatFor(p.place));
    if (used && used !== mine[i]) p.mistake = `nothing uses this file, because ${path.basename(used.file)} is for the same ${p.place?.origin ? "repo" : "folder"}`; // biome-ignore format: a line
  }
  const ours = new Set(mine.map((p) => whatFor(p.place)));
  const carried = await Promise.all(
    [...known.values()].map(async (places) => {
      for (const place of places) {
        const file = path.join(place.root, "heatpipe.toml");
        // (your own file counts alone)
        if (!ours.has(whatFor(place)) && (await Bun.file(file).exists())) return [await listed(file, place)];
      }
      return [];
    }),
  );
  const byName = (a: Listed, b: Listed) => (a.name === b.name ? 0 : a.name < b.name ? -1 : 1);
  return [...mine.toSorted(byName), ...carried.flat().toSorted(byName)];
}

/** Which of these accounts a folder sent along may go to as well, and what it must leave out by its own project's settings. Throws if
 * there is none: all of a run goes to one machine. */
export async function allowedOn(
  accounts: Account[],
  dir: string,
  configDir: string,
): Promise<{ accounts: Account[]; exclude: string[] }> {
  const its = await resolveProject(dir, configDir);
  const names = [its.account, ...its.others].map((a) => a.name);
  const both = accounts.filter((a) => names.includes(a.name));
  const said = (all: string[]) => all.map((n) => `[accounts.${n}]`).join(" or ");
  if (both.length === 0)
    throw new NoAccountError(
      `${dir} belongs on ${said(names)}, not on ${said(accounts.map((a) => a.name))} with the rest.`,
    );
  return { accounts: both, exclude: its.project.exclude };
}
