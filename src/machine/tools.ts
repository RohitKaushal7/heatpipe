import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { run } from "../shared/proc.ts";
import type { Setup } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";
import { HOME, isBox, type ProjectDirs } from "./dirs.ts";
import { PATH } from "./enter.ts";

const LIB = "/usr/local/lib/heatpipe";
const DIR = path.join(HOME, "tools");
/** Cleared before a machine is saved, as all of /var/tmp is. */
const CACHE = "/var/tmp/heatpipe-mise";
export class ToolsError extends Error {}

const mise = (args: string[]) =>
  run([path.join(LIB, "mise"), ...args], {
    allowFail: true,
    cwd: "/",
    env: {
      ...{ PATH, HOME: path.join(DIR, "home"), MISE_YES: "1" },
      ...{ MISE_DATA_DIR: DIR, MISE_CACHE_DIR: CACHE, MISE_CONFIG_DIR: path.join(DIR, "config") },
      ...{ MISE_CARGO_HOME: path.join(DIR, "cargo"), MISE_RUSTUP_HOME: path.join(DIR, "rustup") },
    },
  });

const known = new Map<string, Promise<Record<string, string>>>();
/** What a command's environment needs for these versions, which are installed if they aren't yet. Each version has a folder of its
 * own, so projects with different ones don't meet. */
export function toolEnv(tools: Record<string, string>, log: (line: string) => void): Promise<Record<string, string>> {
  const names = Object.entries(tools)
    .map(([tool, version]) => `${tool}@${version}`)
    .sort();
  if (names.length === 0) return Promise.resolve({});
  const key = names.join(" ");
  let env = known.get(key);
  if (!env) {
    env = install(names, log);
    known.set(key, env);
    env.catch(() => known.delete(key)); // (the next run tries again)
  }
  return env;
}

async function install(names: string[], log: (line: string) => void): Promise<Record<string, string>> {
  await mkdir(path.join(DIR, "home"), { recursive: true });
  const there = await Promise.all(names.map(async (n) => (await mise(["where", n])).code === 0));
  const missing = names.filter((_, i) => !there[i]);
  if (missing.length > 0) log(`installing ${missing.join(", ")}`);
  const r = await mise(["env", "--json", ...names]);
  const said = Buffer.from(r.stdout).toString();
  if (r.code !== 0 || !said.trim()) {
    const why = r.stderr.split("\n").filter((l) => l.includes("ERROR") && !/Version:|verbose/.test(l));
    throw new ToolsError(`${names.join(" ")} can't be installed: ${why.join("\n") || r.stderr.trim()}`);
  }
  const env: Record<string, string> = JSON.parse(said);
  // Commands may read these folders, not write there: what they install or fetch themselves goes to their own home.
  for (const k of ["GOBIN", "CARGO_HOME", "CARGO_INSTALL_ROOT"]) delete env[k];
  const bins = (env.PATH ?? "").split(":").filter((p) => p.startsWith(`${DIR}/`));
  return { ...env, PATH: [...bins, PATH].join(":") };
}

let turn: Promise<unknown> = Promise.resolve();
/** Whether heatpipe may change this system: it made it, as a machine in a cloud or as a container. */
const isOurs = async () =>
  (await isBox()) || (await run(["sh", path.join(LIB, "off.sh"), "ours"], { allowFail: true })).code === 0;
const told = new Set<string>();
const markOf = (p: ProjectDirs) => path.join(p.dir, "setup-key");

/** Installs a project's system packages and runs its script, as root, once for each version of them. One at a time: they may be
 * about the same things. With `gone` a script is stopped, so that one that hangs doesn't hold up whoever comes next. */
export function ensureSetup(
  p: ProjectDirs,
  setup: Setup | null,
  log: (line: string) => void,
  gone: AbortSignal,
): Promise<void> {
  if (!setup) return Promise.resolve();
  let mayStart = false;
  const telling = setTimeout(
    () => mayStart || log("waiting for another command to set up its system packages or script"),
    2000,
  );
  const mine = turn.then(async () => {
    mayStart = true;
    clearTimeout(telling);
    if (gone.aborted) return;
    const mark = Bun.file(markOf(p));
    if ((await mark.exists()) && (await mark.text()).trim() === setup.key) return;
    const what = [setup.apt.length > 0 && `its system packages (${setup.apt.join(", ")})`, setup.script && "its script"]
      .filter(Boolean)
      .join(" and ");
    if (!(await isOurs())) {
      const once = `${p.key} ${setup.key}`;
      if (!told.has(once)) log(`you made this machine yourself, so heatpipe leaves ${what} for you to set up`);
      told.add(once);
      return;
    }
    log(`setting up ${p.name}: ${what}`);
    if (setup.apt.length > 0) await apt(setup.apt);
    if (setup.script) await script(setup.script, gone);
    await mkdir(p.dir, { recursive: true });
    await writeFile(markOf(p), `${setup.key}\n`);
  });
  turn = mine.catch(() => {});
  return mine;
}

const spoken = new Map<string, Promise<boolean>>();
/** Whether programs here know this language. One that is missing is made, which takes a third of a second, once. */
function speaks(name: string): Promise<boolean> {
  let known = spoken.get(name);
  if (!known) {
    known = (async () => {
      const plain = (n: string) => n.toLowerCase().replace("utf-8", "utf8");
      const has = async () => {
        const r = await run(["locale", "-a"], { allowFail: true });
        return Buffer.from(r.stdout)
          .toString()
          .split("\n")
          .some((l) => plain(l) === plain(name));
      };
      if (/^(C|POSIX)(\.utf-?8)?$/i.test(name) || (await has())) return true;
      const [, language] = name.match(/^([a-z]{2,3}(?:_[A-Z]{2})?)\.utf-?8$/i) ?? [];
      if (!language || !(await isOurs())) return false;
      await run(["localedef", "-i", language, "-f", "UTF-8", `${language}.UTF-8`], { allowFail: true });
      return has();
    })().catch(() => false);
    spoken.set(name, known);
  }
  return known;
}
/** A run's environment, without the languages that can't be had here: a program would complain about each. */
export async function languages(env: Record<string, string>): Promise<Record<string, string>> {
  const all = await Promise.all(
    Object.entries(env).map(async ([k, v]) =>
      /^(LANG|LC_\w+)$/.test(k) && (!(await speaks(v)) || v === "C") ? [] : [[k, v]],
    ),
  );
  return Object.fromEntries(all.flat());
}

/** For apt: it asks nothing, and restarts no services after an update, of which our runner would be one. */
export const APT_ENV = { DEBIAN_FRONTEND: "noninteractive", NEEDRESTART_SUSPEND: "1", NEEDRESTART_MODE: "l" };
const limit = () => AbortSignal.timeout(times().building);

async function apt(packages: string[]): Promise<void> {
  const get = ["apt-get", "-o", "DPkg::Lock::Timeout=300", "-yq"];
  const o = { allowFail: true, env: APT_ENV, signal: limit() };
  await run(["dpkg", "--configure", "-a"], o); // (one that was stopped in the middle)
  await run([...get, "update"], o); // (an address that is away for a moment isn't the end)
  const r = await run([...get, "install", "--no-remove", "--no-install-recommends", ...packages], o);
  if (r.code !== 0) throw new ToolsError(`apt-get couldn't install ${packages.join(", ")}:\n${tail(r)}`);
}
async function script(text: string, gone: AbortSignal): Promise<void> {
  const dir = await mkdtemp("/root/heatpipe-script-");
  try {
    const file = path.join(dir, "setup.sh");
    await writeFile(file, text);
    await chmod(file, 0o700);
    const late = limit();
    const signal = AbortSignal.any([gone, late]);
    const r = await run(["bash", file], { allowFail: true, cwd: "/root", env: APT_ENV, signal });
    if (late.aborted)
      throw new ToolsError(`its script was stopped after ${times().building / 60_000} minutes:\n${tail(r)}`);
    if (r.code !== 0) throw new ToolsError(`its script failed (exit ${r.code}):\n${tail(r)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const tail = (r: { stdout: Uint8Array; stderr: string }) =>
  `${Buffer.from(r.stdout)}${r.stderr}`.trim().split("\n").slice(-15).join("\n");

/** What has been set up for each project here, by its key. */
export async function setupsHere(keys: string[]): Promise<Record<string, string>> {
  const found = await Promise.all(
    keys.map(async (key) => {
      const mark = Bun.file(path.join(HOME, "projects", key, "setup-key"));
      return (await mark.exists()) ? [[key, (await mark.text()).trim()] as const] : [];
    }),
  );
  return Object.fromEntries(found.flat());
}
