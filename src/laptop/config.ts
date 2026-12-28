import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { run } from "../shared/proc.ts";
import type { BaseSpec } from "../shared/protocol.ts";
import { NO_GIT_ENV } from "./snapshot.ts";

/** A machine and whose work may go to it. */
export type Account = { name: string; host: string; owners: string[]; folders: string[]; sshConfig?: string };
export type ProjectConfig = {
  name: string;
  /** New files that aren't sent, as in .gitignore. */
  exclude: string[];
  /** Names of environment variables that are passed on. */
  env: string[];
  /** The branch a base is made of. */
  branch: string;
  base: BaseSpec | null;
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
      const r = reader(t, `${file}, accounts.${name}`, ["host", "owners", "folders", "ssh_config"]);
      const host = r.text("host");
      if (!host) throw new Error(`${file}, accounts.${name}: host is missing`);
      const sshConfig = r.text("ssh_config");
      const folders = r.list("folders").map(expand);
      return {
        name,
        host,
        owners: r.list("owners").map((o) => o.toLowerCase()),
        folders: await Promise.all(folders.map((f) => realpath(f).catch(() => f))),
        ...(sshConfig ? { sshConfig: expand(sshConfig) } : {}),
      };
    }),
  );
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
      `No machine is set up yet. Write ${file}:\n\n[accounts.work]\nhost = "a name from your SSH config"\nowners = ["a GitHub owner whose repos may run there"]\nfolders = ["~/a/folder/that/may/run/there"]\n`,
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

function readProject(t: Table, where: string, name: string): ProjectConfig {
  const r = reader(t, where, ["repo", "name", "exclude", "env", "branch", "base"]);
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
  };
}

const safeName = (s: string) => s.replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "") || "folder";

export async function resolveProject(dir: string, configDir: string): Promise<Resolved> {
  const place = await placeOf(dir);
  const account = accountFor(place, await readAccounts(configDir), configDir);
  const plainName = safeName(path.basename(place.origin ?? place.root));
  let project = readProject({}, "", plainName);
  const carried = path.join(place.root, "heatpipe.toml");
  const own = await readToml(carried);
  if (own) project = readProject(own, carried, plainName);
  const dirOfProjects = path.join(configDir, "projects");
  for (const f of (await readdir(dirOfProjects).catch(() => [])).filter((f) => f.endsWith(".toml"))) {
    const file = path.join(dirOfProjects, f);
    const t = await readToml(file);
    if (t && place.origin && normalizeOrigin(`${t.repo ?? ""}`) === place.origin)
      project = readProject(t, file, path.basename(f, ".toml"));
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
