import { needMachine } from "../laptop/ask.ts";
import { archiveLink, type MainBase, mainBase, requestBase } from "../laptop/base.ts";
import { type Resolved, resolveProject } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { LinkLostError, type ProjectLink } from "../laptop/link.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { raise, say } from "./common.ts";

/** Builds a base and says so. A failure is remembered, so that it is told once and not tried again by every run. */
async function build(
  link: ProjectLink,
  p: Resolved,
  want: MainBase,
  log: (line: string) => void,
  quiet = false,
): Promise<void> {
  const db = openDb(stateRoot());
  const start = performance.now();
  try {
    const info = await requestBase(link, { ...want, url: await archiveLink(p.origin, want.commit) }, log);
    db.baseWorked(p.key);
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    if (!quiet) say(`heatpipe: base ${info.id} is ready, ${Math.ceil(info.bytes / 1e6)} MB, in ${seconds} s`);
  } catch (e) {
    if (!(e instanceof LinkLostError)) db.baseBroke(p.key, want.id, (e as Error).message); // (that says nothing about it)
    throw e;
  }
}
const about = (p: Resolved, want: MainBase) => `building a base of ${p.project.branch} at ${want.commit.slice(0, 9)}`;

/** For a run in a project that should have a base and has none on this machine. True if one was built. If it can't be, that is
 * said once, and the run installs its own packages. */
export async function ensureBase(
  link: ProjectLink,
  dir: string,
  p: Resolved,
  /** Hears each step, instead of a line for the whole. */
  log?: (line: string) => void,
): Promise<boolean> {
  if (!p.project.base || link.hello.base) return false;
  const want = await mainBase(dir, p);
  if (!want) return false;
  if (openDb(stateRoot()).isBroken(p.key, want.id)) return false;
  if (!log) say(`heatpipe: ${about(p, want)}, which is needed once and takes a minute or so`);
  try {
    await build(link, p, want, log ?? (() => {}), log !== undefined);
    return true;
  } catch (e) {
    if (e instanceof LinkLostError) throw e; // (to be asked for again on another connection)
    say(`heatpipe: ${(e as Error).message}\nheatpipe: so this runs without a base`);
    return false;
  }
}

export async function buildBase(args: string[]): Promise<number> {
  if (args.length > 0 && args[0] !== "--host") raise(`${args[0]} isn't an option of heatpipe base build`);
  const p = await resolveProject(process.cwd(), configDir());
  if (!p.project.base) raise(`${p.project.name} has no [base] in its config, so there is nothing to build.`);
  const want = await mainBase(process.cwd(), p);
  if (!want) raise(`This repo has no origin/${p.project.branch}. Run git fetch first.`);
  const machine = needMachine({
    account: p.account.name,
    host: args[1],
    project: { key: p.key, name: p.project.name },
    dir: process.cwd(),
    maxMs: 0,
    command: "heatpipe base build",
    say: (line) => say(`heatpipe: ${line}`),
  });
  try {
    const link = await machine.first();
    say(`heatpipe: ${about(p, want)}`);
    await build(link, p, want, (line) => say(`  ${line}`));
    return 0;
  } finally {
    machine.close();
  }
}
