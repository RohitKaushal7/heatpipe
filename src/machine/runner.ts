import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { run as runProgram } from "../shared/proc.ts";
import { RUNNER_SOCKET, SPEAKS, type ToLaptop, type ToMachine, type Use } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";
import { serveWires, type Wire } from "../shared/wire.ts";
import { whatNow } from "./away.ts";
import { ArchiveError, buildBase, currentBase, currentBases } from "./base.ts";
import { dropProject, findUnused, markUsed, sweepGone } from "./clean.ts";
import { isBox, PROJECTS, projectDirs } from "./dirs.ts";
import { writeStandIns } from "./enter.ts";
import type { Running } from "./exec.ts";
import { sweepRuns } from "./layer.ts";
import { ClosingError, type Place, type Run, Runs, reasonFor, spell } from "./runs.ts";
import { prepareSave, setupHere, updateSystem } from "./saving.ts";
import { forgetStore, hasManyPacks, openStore, tidyStore } from "./store.ts";
import { setupsHere } from "./tools.ts";

// The machine's side of heatpipe: a system service that listens on a socket file. SSH brings the laptop's connections to it.

const runs = new Runs();
/** This file's own name says which version it is: runner-<hash>.js, which runner.js leads to. */
const version = path.basename(await realpath(process.argv[1]!)).replace(/^runner-|\.js$/g, "");
/** Tells this process from the next one. */
const runner = crypto.randomUUID().slice(0, 8);

const projectsHere = async () => (await readdir(PROJECTS).catch(() => [])).filter((key) => !key.startsWith("."));
const storeOf = (projectDir: string) => path.join(projectDir, "store.git");
async function open(msg: Extract<ToMachine, { t: "open" }>): Promise<Place & { hello: ToLaptop }> {
  const project = projectDirs(msg.project.key, msg.project.name);
  const store = await openStore(storeOf(project.dir));
  await markUsed(project.dir);
  const [base, have] = await Promise.all([currentBase(project), store.have()]);
  return { project, store, base, hello: { t: "hello", runner, have, base } };
}

/** What the laptop said last, and what to go by until it says something. */
const laptop = { heardAt: performance.now(), idle: times().idle, lost: times().lost, watcher: false };
/** When each base that is being built was begun. */
const builds = new Set<{ since: number }>();
const isBuilding = () => [...builds].some((b) => performance.now() - b.since < times().building);

async function use(): Promise<Use> {
  const list = runs.list().map((r) => ({
    id: r.id,
    project: r.project,
    state: r.state,
    for: Date.now() - r.since,
    load: runs.loads.run(r.id),
  }));
  const [bases, machine, projects] = await Promise.all([currentBases(), setupHere(), projectsHere()]);
  const holds = { bases, setup: { ...(await setupsHere(projects)), ...machine, runner: version } };
  return {
    version,
    speaks: SPEAKS,
    inUse: runs.inUse,
    idleFor: Math.round(runs.idleFor),
    building: isBuilding(),
    runs: list,
    holds,
    load: runs.loads.machine(),
  };
}

/** The one way this machine goes off, which refuses if heatpipe didn't make it. */
async function switchOff(why: string): Promise<void> {
  const r = await runProgram(["sh", "/usr/local/lib/heatpipe/off.sh", "now", why], { allowFail: true });
  if (r.code === 2) throw new Error("the cloud didn't stop this machine, so it stays on for now");
  if (r.code !== 0) throw new Error("heatpipe didn't create this machine, so it won't shut it down");
}

let refusedAt = Number.NEGATIVE_INFINITY;
/** Four times a second. */
async function lookAround(): Promise<void> {
  const list = runs.list();
  const running = list.some((r) => !r.over);
  const now = performance.now();
  const what = whatNow(
    { running, held: list.some((r) => r.over), idleFor: runs.idleFor },
    { ...laptop, silentFor: now - laptop.heardAt },
  );
  for (const r of list) {
    r.closeIfQuiet(laptop.idle);
    if (now - r.keptAt > times().keep && r.visitors === 0) void runs.drop(r.id).catch(console.error);
  }
  for (const r of list) if (now - r.endedAt > times().forget) void runs.drop(r.id).catch(console.error);
  if (runs.closing && runs.closedFor > times().closed) runs.reopen(); // (whoever closed it hasn't deleted it)
  if (what === "stop runs") for (const r of list) r.over || r.giveUp();
  if (what !== "off" || now - refusedAt < 60_000) return;
  refusedAt = now; // (asked again in a minute: the cloud may not have answered whose machine this is)
  runs.close("itself"); // (so that no run comes in between)
  await switchOff("the laptop is gone").catch(() => runs.reopen());
}

/** The connections that are about a project, by its key. */
const opened = new Map<Wire<ToMachine, ToLaptop>, string>();
/** On a machine of somebody's own, which is never deleted: takes away what nobody uses any more. */
let cleanedAt = Number.NEGATIVE_INFINITY;
async function cleanUp(): Promise<void> {
  if (performance.now() - cleanedAt < times().clean || runs.inUse || runs.closing || isBuilding()) return;
  cleanedAt = performance.now();
  const full = async () => {
    const all = await projectsHere();
    const many = await Promise.all(all.map((key) => hasManyPacks(storeOf(path.join(PROJECTS, key)))));
    return all.filter((_, i) => many[i]);
  };
  await sweepGone(PROJECTS);
  if ((await findUnused(PROJECTS)).length + (await full()).length === 0) return;
  if (runs.inUse || runs.closing || isBuilding()) {
    cleanedAt = Number.NEGATIVE_INFINITY; // (somebody was quicker: at the next look)
    return;
  }
  runs.close("itself"); // (so that no command comes in between; one that does asks again)
  try {
    for (const key of await findUnused(PROJECTS)) {
      await dropProject(PROJECTS, key);
      console.log(`${key} wasn't used for a long time, so it is gone`);
      forgetStore(storeOf(path.join(PROJECTS, key)));
      // A laptop keeps one ready for its next command, which would go by what was here.
      for (const [w, its] of opened) if (its === key) w.close();
    }
    // (one that can't be put together works as before, and is no reason to leave the others)
    for (const key of await full()) await tidyStore(storeOf(path.join(PROJECTS, key))).catch(console.error);
  } finally {
    runs.reopen("itself"); // (a laptop may have closed it meanwhile, to put another runner here)
  }
}

/** One connection, until it ends. */
async function session(w: Wire<ToMachine, ToLaptop>): Promise<void> {
  let place: Place | null = null;
  let run: Run | null = null;
  const building: Running[] = [];
  let gone = false;
  const left = new AbortController();
  const here = () => place ?? raise("say which project it is about first");
  const mine = () => (run?.isFollowedBy(w) ? run : null); // (a later connection may have taken the run over)
  try {
    for await (const { msg, body } of w.frames()) {
      if (msg.t !== "how") laptop.heardAt = performance.now();
      try {
        if (msg.t === "here") {
          const { idle, lost, watcher, busy } = msg;
          Object.assign(laptop, { idle, lost, watcher });
          runs.daemonIsClosing(msg.closing);
          if (busy) runs.used();
          await w.send({ t: "use", use: await use() });
        } else if (msg.t === "how") await w.send({ t: "use", use: await use() });
        else if (msg.t === "close") {
          if (!runs.inUse && !isBuilding()) runs.close(msg.check ? "check" : "daemon");
          await w.send({ t: "closed", ok: runs.closing });
        } else if (msg.t === "reopen") runs.reopen();
        else if (msg.t === "prepareSave") {
          if (!runs.closing) throw new Error("the machine is still open to commands");
          await prepareSave();
          await w.send({ t: "ready" });
        } else if (msg.t === "update") {
          const update = { since: performance.now() };
          builds.add(update);
          void updateSystem()
            .catch(console.error)
            .finally(() => builds.delete(update));
        } else if (msg.t === "off") await switchOff("asked to by the laptop");
        else if (msg.t === "open") {
          if (runs.closing) throw new ClosingError();
          const { hello, ...rest } = await open(msg);
          place = rest;
          opened.set(w, rest.project.key);
          await w.send(hello);
        } else if (msg.t === "run") {
          run = runs.start(msg.id, here(), msg.req, body);
          run.follow(w, 0);
        } else if (msg.t === "look") {
          run = runs.look(msg);
          run.follow(w, 0);
        } else if (msg.t === "attach") {
          run = runs.get(msg.id);
          if (!run) await w.send({ t: "unknown", id: msg.id, runner });
          else {
            run.leave(w);
            await w.send({ t: "attached", stdin: run.stdinGot });
            run.follow(w, msg.from);
          }
        } else if (msg.t === "got") mine()?.got(msg.to);
        else if (msg.t === "stdin") mine()?.stdin(body);
        else if (msg.t === "stdinEnd") mine()?.stdinEnd();
        else if (msg.t === "resize") mine()?.resize(msg);
        else if (msg.t === "signal") {
          if (run) mine()?.signal(msg.name);
          else for (const r of building) r.signal(msg.name);
        } else if (msg.t === "fetch") {
          await mine()?.sendFiles({ skip: new Set(msg.skip), part: msg.part }, w);
          await w.send({ t: "sent" });
        } else if (msg.t === "done") {
          if (mine() && !run!.hold()) void runs.drop(run!.id).catch(console.error);
          run = null;
        } else if (msg.t === "cancel") {
          if (runs.get(msg.id)?.state !== "kept") void runs.drop(msg.id).catch(console.error);
        } else if (msg.t === "buildBase") {
          const { project, store } = here();
          if (runs.closing) throw new ClosingError();
          const build = { since: performance.now() };
          builds.add(build);
          const late = Promise.withResolvers<never>();
          let isLate = false;
          const clock = setTimeout(() => {
            isLate = true;
            const last = building.length > 0 ? "" : ", before its first command had started";
            late.reject(new Error(`the build was stopped after ${spell(times().building)}${last}`));
            for (const r of building) r.signal("SIGKILL");
            left.abort();
          }, times().building);
          const onStart = (r: Running) => {
            building.push(r);
            if (gone || isLate) r.signal("SIGKILL");
          };
          const log = (line: string) => void w.send({ t: "log", line });
          const made = buildBase(project, store, msg.req, body, log, onStart, left.signal);
          void Promise.race([made, late.promise])
            .finally(() => {
              clearTimeout(clock);
              builds.delete(build);
            })
            .then(
              (info) => w.send({ t: "base", info }),
              (e) => w.send({ t: "error", code: e instanceof ArchiveError ? "archive" : "base", message: e.message }),
            );
        }
      } catch (e) {
        await w.send({ t: "error", ...reasonFor(e as Error) });
      }
    }
  } finally {
    gone = true;
    opened.delete(w);
    left.abort();
    run?.leave(w);
    for (const r of building) r.signal("SIGKILL");
    w.close();
  }
}
function raise(message: string): never {
  throw new Error(message);
}

if (process.argv[2] !== "serve") {
  console.error("heatpipe's runner is started by heatpipe");
  process.exit(2);
}
await mkdir(path.dirname(RUNNER_SOCKET), { recursive: true });
await writeStandIns();
await sweepRuns(); // (whatever an earlier runner had going ended with it)
const alive = () => writeFile(path.join(path.dirname(RUNNER_SOCKET), "alive"), "");
await alive();
setInterval(() => void alive().catch(console.error), 20_000); // (off.sh looks at its age)
setInterval(() => void lookAround().catch(console.error), 250);
setInterval(() => runs.loads.tick(), 1000);
if (await isBox()) {
  setInterval(() => void cleanUp().catch(console.error), Math.min(times().clean, 60_000));
  // A command that took all the memory is ended by the kernel, but it can take a moment until that is free, and then the next one is chosen.
  // In a container that can be its first process, and with that everything in it would end. (On a whole machine it is never chosen.)
  await writeFile("/proc/1/oom_score_adj", "-900").catch(console.error);
}
serveWires<ToMachine, ToLaptop>(RUNNER_SOCKET, (w) => void session(w).catch(console.error));
