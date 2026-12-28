import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { run } from "../shared/proc.ts";
import type { BaseSpec, ToolVersions } from "../shared/protocol.ts";
import { NO_GIT_ENV } from "./snapshot.ts";
import { isVersion, TOOLS } from "./versions.ts";

/** Whose work may go where. */
type Allowed = { name: string; owners: string[]; folders: string[] };
/** A machine someone made and looks after themselves. */
export type HandAccount = Allowed & { host: string; sshConfig?: string };
/** A cloud account in which heatpipe makes machines and deletes them. */
export type CloudAccount = Allowed & {
  cloud: "digitalocean";
  region: string;
  size: string;
  /** Dollars. */
  monthlyLimit: number;
  idleMinutes: number;
  maxRunHours: number;
};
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
  /** Where all this is written, if anywhere. */
  file: string | null;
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
export type Resolved = { key: string; account: Account; project: ProjectConfig; origin: string | null };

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

/** Reads a table's settings and names any it doesn't know, which is usually a typo. */
function reader(t: Table, where: string, known: string[]) {
  const odd = Object.keys(t).find((k) => !known.includes(k));
  if (odd) throw new Error(`${where}: "${odd}" isn't a setting. There are: ${known.join(", ")}`);
  return {
    text(k: string): string | undefined {
      const v = t[k];
      if (v !== undefined && typeof v !== "string") throw new Error(`${where}: ${k} should be text`);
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
        throw new Error(`${where}: ${k} should be a list of texts`);
      return v as string[];
    },
  };
}

export async function readAccounts(configDir: string): Promise<Account[]> {
  const file = path.join(configDir, "config.toml");
  const accounts = ((await readToml(file))?.accounts ?? {}) as Record<string, Table>;
  return Promise.all(
    Object.entries(accounts).map(async ([name, t]) => {
      const where = `${file}, accounts.${name}`;
      const both = ["owners", "folders"];
      if (t.host !== undefined && t.cloud !== undefined)
        throw new Error(
          `${where} has a host and a cloud. A host is a machine of yours; a cloud is where heatpipe makes one.`,
        );
      if (t.host === undefined && t.cloud === undefined)
        throw new Error(`${where} needs a host = "…" or a cloud = "digitalocean". heatpipe init sets one up.`);
      const hand = t.host !== undefined;
      const r = reader(
        t,
        where,
        hand
          ? ["host", "ssh_config", ...both]
          : ["cloud", "region", "size", "monthly_limit", "idle_minutes", "max_run_hours", ...both],
      );
      const folders = r.list("folders").map(expand);
      const allowed: Allowed = {
        name,
        owners: r.list("owners").map((o) => o.toLowerCase()),
        folders: await Promise.all(folders.map((f) => realpath(f).catch(() => f))),
      };
      if (hand) {
        const sshConfig = r.text("ssh_config");
        return { ...allowed, host: r.text("host")!, ...(sshConfig ? { sshConfig: expand(sshConfig) } : {}) };
      }
      const cloud = r.text("cloud");
      if (cloud !== "digitalocean") throw new Error(`${where}: heatpipe can't use "${cloud}" yet, only "digitalocean"`);
      const need = (k: string) => r.text(k) ?? raise(`${where}: ${k} is missing`);
      return {
        ...allowed,
        cloud,
        region: need("region"),
        size: need("size"),
        monthlyLimit: r.number("monthly_limit", 1, 1_000_000) ?? 50,
        idleMinutes: r.number("idle_minutes", 1, 600) ?? 10,
        maxRunHours: r.number("max_run_hours", 0.1, 22) ?? 6, // (a machine takes one for an hour, and doesn't get older than a day)
      };
    }),
  );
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

type Place = { root: string; origin: string | null };
async function placeOf(dir: string): Promise<Place> {
  const top = await ask(dir, "git", "rev-parse", "--show-toplevel");
  const url = top && (await ask(dir, "git", "config", "remote.origin.url"));
  return { root: top ?? (await realpath(dir)), origin: url ? normalizeOrigin(url) : null };
}

/** A repo with an origin goes by its owner alone: a listed folder may hold other people's repos too. */
function accountFor(place: Place, accounts: Account[], configDir: string): Account {
  const file = path.join(configDir, "config.toml");
  if (accounts.length === 0)
    throw new NoAccountError(
      `No machine is set up yet. Run heatpipe init, or for a machine you made yourself write ${file}:\n\n[accounts.work]\nhost = "a name from your SSH config"\nowners = ["a GitHub owner whose repos may run there"]\nfolders = ["~/a/folder/that/may/run/there"]\n`,
    );
  const names = accounts.map((a) => `[accounts.${a.name}]`).join(" or ");
  if (place.origin) {
    const owner = place.origin.split("/")[1] ?? place.origin;
    const account = accounts.find((a) => a.owners.includes(owner));
    if (account) return account;
    throw new NoAccountError(
      `${place.root} belongs to "${owner}", and no account runs that owner's projects. If one should, add it under ${names} in ${file}:\nowners = ["${owner}"]`,
    );
  }
  const account = accounts.find((a) => a.folders.some((f) => place.root === f || place.root.startsWith(`${f}/`)));
  if (account) return account;
  throw new NoAccountError(
    `No account may run ${place.root}. If one should, add it or a folder above it under ${names} in ${file}:\nfolders = ["${place.root}"]`,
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
  if (odd) throw new Error(`${where}, tools: "${odd}" can't be a package of Ubuntu's`);
  const name = r.text("script");
  const file = name && path.resolve(path.dirname(where), expand(name));
  if (file && !(await Bun.file(file).exists())) throw new Error(`${where}, tools: there is no script ${file}`);
  return { versions, apt, script: file ? await Bun.file(file).text() : null };
}

/** A repo's own file can ask for less than yours: it comes with the code, whoever wrote that. */
function refuseCarried(t: Table, file: string, mine: string): void {
  const script = (t.tools as Table | undefined)?.script !== undefined;
  const what =
    t.env !== undefined
      ? "env, which names what is passed on of your environment,"
      : script
        ? "a script, which runs as root,"
        : null;
  if (what) throw new Error(`${file} sets ${what} and only your own configuration may. Put it in ${mine}.`);
}

async function readProject(t: Table, where: string, name: string): Promise<ProjectConfig> {
  const r = reader(t, where, ["repo", "name", "exclude", "env", "branch", "base", "tools"]);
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
    file: where || null,
  };
}

const safeName = (s: string) => s.replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "") || "folder";

export async function resolveProject(dir: string, configDir: string): Promise<Resolved> {
  const place = await placeOf(dir);
  const account = accountFor(place, await readAccounts(configDir), configDir);
  const plainName = safeName(path.basename(place.origin ?? place.root));
  let project = await readProject({}, "", plainName);
  const carried = path.join(place.root, "heatpipe.toml");
  const own = await readToml(carried);
  const dirOfProjects = path.join(configDir, "projects");
  if (own) {
    refuseCarried(own, carried, path.join(dirOfProjects, `${plainName}.toml`));
    project = await readProject(own, carried, plainName);
  }
  for (const f of (await readdir(dirOfProjects).catch(() => [])).filter((f) => f.endsWith(".toml"))) {
    const file = path.join(dirOfProjects, f);
    const t = await readToml(file);
    if (t && place.origin && normalizeOrigin(`${t.repo ?? ""}`) === place.origin)
      project = await readProject(t, file, path.basename(f, ".toml"));
  }
  project.name = safeName(project.name);
  const id = new Bun.CryptoHasher("sha256")
    .update(place.origin ?? place.root)
    .digest("hex")
    .slice(0, 8);
  return { key: `${project.name}-${id}`, account, project, origin: place.origin };
}

/** What a folder sent along must leave out by its own project's settings. Throws unless it may go to the same machine. */
export async function allowedOn(account: Account, dir: string, configDir: string): Promise<string[]> {
  const its = await resolveProject(dir, configDir);
  if (its.account.name !== account.name)
    throw new NoAccountError(
      `${dir} belongs on [accounts.${its.account.name}], not on [accounts.${account.name}] with the rest.`,
    );
  return its.project.exclude;
}
