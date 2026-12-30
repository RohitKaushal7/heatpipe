import { chmodSync, existsSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Use } from "../shared/protocol.ts";
import { realClock, times } from "../shared/times.ts";
import { serveWires, type Wire } from "../shared/wire.ts";
import type { Glance } from "../status/glance.ts";
import { aboutBase, buildBaseOn, type MainBase, mainBase, missingBase, readyBase } from "./base.ts";
import { BoxError, isCurrent, isThere, targetOf, useBox } from "./box.ts";
import { CloudRefused } from "./cloud.ts";
import { cloudFor, cloudOfToken, openCloud } from "./clouds.ts";
import {
  type Account,
  type CloudAccount,
  type HandAccount,
  isCloud,
  moreOf,
  type Resolved,
  readAccounts,
  readSettings,
  resolveProject,
} from "./config.ts";
import { type Contact, contact, StoppedError } from "./contact.ts";
import { type Needs, openDb, type RunRow } from "./db.ts";
import { type Keeper, makeKeeper } from "./keeper.ts";
import { LinkLostError, openProject } from "./link.ts";
import { ownKey } from "./make.ts";
import type { FromDaemon, Need, Room, Status, ToDaemon, Waiting } from "./messages.ts";
import { sweepOutput } from "./output.ts";
import { configDir, glanceFile, laptopId, offFile, socketDir, stateRoot } from "./places.ts";
import { identity, waitsFor, whereIs } from "./process.ts";
import { howLong, makeQueue } from "./queue.ts";
import { type Going, type Job, othersOn, type Place, type Waits } from "./room.ts";
import { isExtra, type MachineEntry } from "./rules.ts";
import { GoneError } from "./run.ts";
import { settle } from "./settle.ts";
import { watchSleep } from "./sleep.ts";
import { readToken } from "./token.ts";
import type { SshTarget } from "./tunnel.ts";
import { fresh } from "./userdata.ts";
import { speaks, version } from "./version.ts";
import { askWatcher, keyName } from "./watcher.ts";

/** After how many minutes a cloud that refused another machine is asked again. */
const ASK_AGAIN = 10;
/** One that couldn't be made ready for a project is tried again after this. */
const AGAIN_FIT = 3_600_000;

/** Where the daemon listens. */
export const daemonSocket = () => path.join(socketDir(), "daemon.sock");
const roomOf = ({ nth, lacks, needs, free, ms }: Waits): Room => ({ nth, lacks, needs, free, ms });
const isAlive = (p: { pid: number; start: string }) => whereIs(p.pid, p.start) === "running";

/** On the desktop, if there is one. The commands say it too. */
function notify(title: string, text: string): void {
  console.error(`${title}: ${text}`);
  const show = process.env.HEATPIPE_NOTIFY || Bun.which("notify-send");
  if (show)
    Bun.spawn([show, "-a", "heatpipe", "-u", "critical", title, text], { stdio: ["ignore", "ignore", "ignore"] });
}

type Command = { wire: Wire<ToDaemon, FromDaemon>; need: Need; machine: string | null; run: string | null } & {
  /** Whose machine it is waiting for, or has. */
  account: string;
  /** Since when it waits for a machine to run on, as performance.now() counts. Null once it runs, or won't. */
  waitsSince: number | null;
  /** Its project's base was being built when somebody last looked. */
  waitsForBase: boolean;
  /** What the queue calls it, and since when it asks, as Date.now() counts. */
  id: string;
  since: number;
  /** What it counts for on a machine. */
  job: Job;
  /** It has been told that it stands in the queue for room, so its patience for a machine to come is over. */
  isQueued: boolean;
  /** For how long it may run on the machine it has. */
  maxMs: number;
  /** Where it may go, in the configuration's order, up to the first cloud. */
  may: { account: Account; maxMs: number }[];
  /** Says something to it while it stands in the queue. */
  tell: ((line: string) => void) | null;
  /** It was let on to its machine, and what it needs is taken there. */
  isIn: boolean;
};
/** Tells a command something. `step`: one of many, for who wants to know exactly. */
type Say = (line: string, step?: boolean, queued?: boolean) => void;
type FirstBase = { about: string; hear: Set<Say>; done: Promise<"built" | "failed" | "lost"> };
/** An account's keeper, and what it goes by. */
type Kept = { keeper: Keeper; token: string; settings: string };

/** One per user: keeps in touch with the machines, knows which commands need one, and cancels what a killed command left. It
 * ends by itself when there is nothing left to do. Resolves then. */
export async function runDaemon(): Promise<void> {
  const db = openDb(stateRoot());
  const me = { pid: process.pid, start: identity(process.pid)! };
  const startedAt = performance.now();
  if (!db.becomeDaemon(me, isAlive)) return;
  const own = version();
  const ended = Promise.withResolvers<void>();
  const contacts = new Map<string, Contact>();
  const commands = new Set<Command>();
  let usedAt = performance.now();
  let ending = false;
  /** A command of another version was here: its daemon is to take over when nobody needs this one. */
  let isOld = false;
  let changed = Promise.withResolvers<void>();
  const change = () => {
    changed.resolve();
    changed = Promise.withResolvers();
  };

  /** By a command that has it, or by one that waits for whichever its account gets. */
  const isWaitedFor = (name: string) => {
    const account = db.machine(name)?.account;
    return [...commands].some((x) => x.machine === name || (x.machine === null && x.account === account));
  };

  /** One for each account on a cloud, from when it is first needed. */
  const keepers = new Map<string, Promise<Kept>>();
  /** Those of them that are there by now. */
  const keepersNow = new Map<string, Keeper>();
  const keeperNow = async (name: string): Promise<Keeper | null> =>
    (await keepers.get(name)?.catch(() => null))?.keeper ?? null;
  /** The keeper of this account, by these settings. `asked`: a command or a person needs it, so a token that has been replaced
   * meanwhile counts from now on. */
  async function keeperFor(account: CloudAccount, asked: boolean): Promise<Keeper> {
    let made = keepers.get(account.name);
    if (!made) {
      made = makeKept(account);
      keepers.set(account.name, made);
      made.catch(() => keepers.delete(account.name));
    }
    const kept = await made;
    const settings = JSON.stringify(account);
    if (kept.settings !== settings) {
      kept.settings = settings;
      kept.keeper.renew(account, cloudFor(account, kept.token), true); // (at Oracle the cloud goes by the size and the disk too)
      db.keepAccount(account);
    }
    const token = asked ? await readToken(account.name) : null;
    if (token && token !== kept.token) {
      kept.token = token;
      kept.keeper.renew(account, cloudFor(account, token));
    }
    return kept.keeper;
  }
  async function makeKept(account: CloudAccount): Promise<Kept> {
    const token = await readToken(account.name);
    if (!token)
      throw new Error(`There is no cloud token for the account "${account.name}". Run heatpipe init in a terminal.`);
    const [key, id] = await Promise.all([ownKey(stateRoot()), laptopId()]);
    db.keepAccount(account);
    const keeper = makeKeeper(account, {
      ...{ cloud: cloudFor(account, token), db, clock: realClock, tag: `heatpipe-${id}`, fresh, isWaitedFor, notify },
      isOff: () => existsSync(offFile()),
      keys: async (cloud) => [await cloud.addKey("heatpipe", key.public)],
      reach: (e, giveUp, about, letIn) => {
        // (at Oracle a machine that is told to go off costs next to nothing from then on, as with a watcher)
        const canGo = () => cloudOfToken(token) === "oracle" || db.watcher(e.account)?.ok === true;
        return reach(e, key.file, giveUp, () => ({ ...about(), watcher: canGo() }), letIn);
      },
    });
    keepersNow.set(account.name, keeper);
    return { keeper, token, settings: JSON.stringify(account) };
  }
  async function reach(
    e: MachineEntry,
    keyFile: string,
    giveUp: AbortSignal,
    about: () => { idle: number; closing: boolean; watcher: boolean },
    letIn: () => void,
  ): Promise<Contact> {
    const { name, hostKey } = e;
    const to = { name, address: e.address!, hostKey, keyFile };
    await settle(to, giveUp, letIn);
    const c = contact(to, {
      name,
      here: () => ({
        busy: isWaitedFor(name),
        ...about(),
        lost: times().lost,
      }),
    });
    giveUp.addEventListener("abort", () => c.stop(), { once: true });
    await c.up();
    return c;
  }
  const cloudAccounts = async () => (await readAccounts(configDir())).filter(isCloud);
  /** The cloud accounts there are, and those that have a machine or an image: these are looked after also when the configuration
   * can't be read, or doesn't have them any more, by the settings that counted last. */
  async function everyAccount(): Promise<{ accounts: CloudAccount[]; mistake: string | null }> {
    let mistake: string | null = null;
    const read = await cloudAccounts().catch((e) => {
      mistake = (e as Error).message;
      return [] as CloudAccount[];
    });
    const names = new Set([...db.machines(), ...db.images()].map((x) => x.account));
    for (const a of read) names.delete(a.name);
    const others = [...names].map((name) => db.account(name)).filter((a) => a !== null);
    return { accounts: [...read, ...others], mistake };
  }
  /** The keeper of the account a machine of heatpipe's is in. */
  async function keeperOf(name: string): Promise<Keeper | null> {
    const e = db.machine(name);
    const account = e && (await everyAccount()).accounts.find((a) => a.name === e.account);
    return account ? keeperFor(account, false) : null;
  }

  /** A machine of somebody's own goes by its account and host. */
  const ownName = (a: HandAccount) => `host:${a.name}:${a.host}`;
  type Own = {
    /** What the configuration says now. */
    account: HandAccount;
    /** Since when heatpipe is being set up there, as performance.now() counts. */
    settlingSince: number | null;
    /** One look or change at a time. */
    using: Promise<SshTarget> | null;
    /** As performance.now() counts. */
    lookedAt: number;
  };
  const owns = new Map<string, Own>();
  const leavingOwn = new AbortController();
  function ownContact(account: HandAccount): Contact {
    const name = ownName(account);
    const own: Own = owns.get(name) ?? {
      account,
      settlingSince: null,
      using: null,
      lookedAt: Number.NEGATIVE_INFINITY,
    };
    own.account = account;
    owns.set(name, own);
    /** Looks at the container and has it as the account says. */
    const use = (patience?: number): Promise<SshTarget> => {
      own.using ??= (async () => {
        const key = await ownKey(stateRoot());
        const { account: a } = own;
        const box = await useBox(a, key, {
          ...{ giveUp: leavingOwn.signal, patience },
          settling() {
            own.settlingSince = performance.now();
          },
        });
        if (JSON.stringify(box) !== JSON.stringify(db.box(a.name))) db.setBox(a.name, box);
        own.lookedAt = performance.now();
        return targetOf(a, box, key.file);
      })().finally(() => {
        own.settlingSince = null;
        own.using = null;
      });
      return own.using;
    };
    const lookLater = () => void use().catch((e) => console.error(`${name}: ${e.message}`));
    let c = contacts.get(name);
    if (!c) {
      const here = () => ({
        ...{ busy: isWaitedFor(name), closing: false },
        ...{ idle: times().idle, lost: times().lost, watcher: false },
      });
      // Never by the record alone: the machine can have other addresses by now, which no command is to reach, not even the first.
      c = contact(({ patience }) => use(patience), { name, here });
      contacts.set(name, c);
    } else if (c.isUp && !own.using) {
      const known = db.box(account.name);
      const isOld = performance.now() - own.lookedAt > times().lookAgain;
      if (isOld || (known && !isCurrent(account, known))) lookLater(); // (new limits)
    }
    return c;
  }
  /** Whether a machine is there because the first of its account was full. */
  const isMore = (e: MachineEntry, all: MachineEntry[]) =>
    isExtra(e, all, { now: Date.now(), maxRun: (db.account(e.account)?.maxRunHours ?? 6) * 3_600_000 });
  type Reachable = Pick<Contact, "name" | "socket" | "silentFor" | "cancel">;
  /** The machine a command had, if it is still there and can be reached at this moment. */
  async function contactFor(name: string): Promise<Reachable | null> {
    const there = contacts.get(name);
    if (there) return there;
    if (!name.startsWith("host:")) return ((await keeperOf(name))?.reachedOne(name) as Contact | null) ?? null;
    const all = await readAccounts(configDir()).catch(() => []);
    const account = all.flatMap((a) => (isCloud(a) ? [] : [a])).find((a) => ownName(a) === name);
    return account ? ownContact(account) : null;
  }

  /** The runs whose command has been connected to this daemon. */
  const connected = new Set<string>();
  /** Whether the command that waits for this run is still there. */
  function isAwaited(r: RunRow): boolean {
    if ([...commands].some((x) => waitsFor(x, r))) return true;
    const now = whereIs(r.pid, r.pidStart);
    // In a sandbox of its own its number says nothing here. It would be connected, but for the moment after a daemon's start.
    const mayStillCome = !connected.has(r.id) && performance.now() - startedAt < times().back;
    return now === "running" || (now === "elsewhere" && mayStillCome);
  }
  /** Cancels the runs whose command is gone, however it went and whoever was the daemon then. */
  let reaping = false;
  async function reap(): Promise<void> {
    if (reaping) return;
    reaping = true;
    try {
      for (const r of db.openRuns()) {
        if (isAwaited(r)) continue;
        const c = await contactFor(r.machine).catch(() => null);
        const gone = r.machine.startsWith("heatpipe-") && !db.machine(r.machine);
        const forgotten = Date.now() - r.at > 24 * 3_600_000;
        if (c?.silentFor === 0 ? await c.cancel(r.id) : gone || forgotten)
          db.endRun(r.id, { code: null, at: Date.now() });
      }
      // One that arrived there after its end was noted here, as from a command that was killed just then.
      const leftOver = (u: Use | null) =>
        (u?.runs ?? []).filter(({ id, state }) => {
          const ended = state === "kept" ? null : db.run(id)?.endedAt;
          return ended && Date.now() - ended > 5000;
        });
      for (const c of await all())
        if (c.silentFor === 0 && leftOver(c.use).length > 0)
          for (const { id } of leftOver(await c.ask())) await c.cancel(id); // (asked again: a folder may be kept by now)
    } finally {
      reaping = false;
    }
  }

  async function serve(wire: Wire<ToDaemon, FromDaemon>): Promise<void> {
    let command: Command | null = null;
    const say: Say = (line, step, queued) => void wire.send({ t: "log", line, step, queued });
    const pidOf = () => ({ pid: command!.need.who.pid, pidStart: command!.need.who.start });
    await wire.send({ t: "hello", pid: me.pid });
    try {
      for await (const { msg } of wire.frames()) {
        usedAt = performance.now();
        if (msg.t === "need" || msg.t === "again") {
          command ??= {
            ...{ wire, need: msg, account: msg.account, machine: null, run: null },
            ...{ waitsSince: null, waitsForBase: false, isQueued: false, isIn: false, maxMs: msg.maxMs },
            ...{ may: [], tell: null },
            ...{ id: `${++asked}`, since: msg.since ?? Date.now() },
            // (a shell needs nothing until something is typed, and then what it uses counts)
            job: msg.shell ? { needs: NOTHING } : { needs: needsOf(msg.project.key, msg), cpus: msg.cpus },
          };
          if (msg.t === "need") {
            command.waitsSince ??= performance.now();
            command.isIn = false; // (it asks again: what it had was about to go)
          }
          if (msg.who.version !== own) {
            isOld = true;
            if (msg.who.speaks !== speaks()) {
              if (msg.t === "need" && msg.patience !== undefined) {
                await wire.send(LATER);
                continue;
              }
              await outlive(say);
              return stop();
            }
          }
          if (!commands.has(command)) {
            const one = command;
            commands.add(one);
            void wire.closed.then(() => commands.delete(one)); // (at once, also while a machine is still being made for it)
          }
          const { patience } = msg;
          const giving =
            msg.t === "again"
              ? giveAgain(command, msg.machine)
              : patience === undefined
                ? give(command, say)
                : giveSoon(command, patience, say);
          const gave = await giving.catch((e): FromDaemon | "can't" =>
            e instanceof GoneError
              ? { t: "gone", message: e.message }
              : e instanceof CloudRefused
                ? { t: "refused", message: e.message, status: e.status }
                : msg.who.version !== own
                  ? "can't"
                  : { t: "refused", message: e.message },
          );
          if (gave === "can't") {
            // Perhaps only we can't: a newer heatpipe may have written what we don't understand, as a setting in config.toml. Its own daemon
            // says so if it can't either.
            commands.delete(command);
            if (msg.t === "need" && msg.patience !== undefined) {
              await wire.send(LATER);
              continue;
            }
            await outlive(say);
            return stop();
          }
          if (gave.t !== "machine") Object.assign(command, { waitsSince: null, isIn: false });
          else command.isIn = true;
          await wire.send(gave);
        } else if (msg.t === "run") {
          const { id, machine, command: text, route } = msg;
          Object.assign(command!, { run: id, waitsSince: null });
          connected.add(id);
          db.startRun({
            id,
            machine,
            project: command!.need.project.key,
            command: text,
            ...pidOf(),
            at: Date.now(),
            ...route,
            seat: seatOn(machine),
            ...command!.need.where,
          });
          // (a machine says how busy it is every ten seconds, and many commands are over by then)
          void Bun.sleep(2000)
            .then(all)
            .then((cs) => cs.find((c) => c.name === machine)?.ask())
            .catch(() => {});
        } else if (msg.t === "ended") {
          connected.delete(msg.id);
          const { code, cpuMs, ram } = msg;
          db.endRun(msg.id, { code, at: Date.now(), cpuMs, ram });
          if (command) command.isIn = false;
          queue.look();
        } else if (msg.t === "status") {
          const now = await status(msg.live === true);
          if (msg.for) Object.assign(now, wouldBe(msg.for));
          await wire.send({ t: "status", status: now });
        } else if (msg.t === "down") {
          const got = await down(msg).catch((e): FromDaemon => ({ t: "refused", message: e.message }));
          await wire.send(got);
        } else if (msg.t === "rebuild") {
          const got = await rebuild(msg.account).catch((e): FromDaemon => ({ t: "refused", message: e.message }));
          await wire.send(got);
        }
      }
    } finally {
      if (command) {
        commands.delete(command);
        queue.leave(command.id);
      }
      usedAt = performance.now();
      change();
      wire.close();
      void Bun.sleep(30)
        .then(reap) // (a killed process may take a moment to be gone)
        .then(() => isOld && commands.size === 0 && !ending && stop());
    }
  }

  /** What stood in the way of an account when a live status last asked for it. */
  const inTheWay = new Map<string, { at: number; error: string }>();
  async function accountStatus(a: CloudAccount, live: boolean): Promise<Status["accounts"][number]> {
    const last = inTheWay.get(a.name);
    // (without a token there is no keeper, and each try reads the keychain)
    if (live && last && performance.now() - last.at < 10_000) return { account: a.name, error: last.error };
    try {
      const got = await (await keeperFor(a, !live)).status({ live });
      inTheWay.delete(a.name);
      return { ...got, watcher: db.watcher(a.name), ...(a.cloud === "oracle" && { stopsItself: true as const }) };
    } catch (e) {
      const { message: error } = e as Error;
      inTheWay.set(a.name, { at: performance.now(), error });
      return { account: a.name, error };
    }
  }
  const waiting = (): Waiting[] =>
    [...commands].flatMap((one): Waiting[] => {
      const { need, machine, waitsSince } = one;
      if (waitsSince === null) return [];
      const { command = "", project } = need;
      const { account } = one;
      const w = queue.of(one.id);
      if (w) {
        const room = roomOf(w);
        const said = {
          command,
          project: project.key,
          account,
          machine: w.place,
          for: performance.now() - waitsSince,
          cpus: need.cpus,
          ...need.where,
        };
        return [{ ...said, why: "machine", room }];
      }
      // (when the base is there, the command is on its way, but not yet running)
      const isBase = need.builds || firstBases.has(`${machine} ${project.key}`);
      one.waitsForBase = machine !== null && (one.waitsForBase || isBase);
      const why = one.waitsForBase ? "base" : "machine";
      return [
        {
          ...{ command, project: project.key, account, machine, for: performance.now() - waitsSince, why },
          ...{ cpus: need.cpus, ...need.where },
        },
      ];
    });
  async function status(live: boolean): Promise<Status> {
    const { accounts: every, mistake } = await everyAccount();
    const accounts = await Promise.all(every.map((a) => accountStatus(a, live)));
    if (mistake) accounts.push({ account: "config.toml", error: mistake });
    await Promise.all([...contacts.values()].map((c) => c.ask()));
    const hands = [...contacts.values()].map((c) => ({ name: c.name, up: c.isUp, use: c.use }));
    const kept = (await all()).flatMap((c) =>
      (c.use?.runs ?? [])
        .filter((r) => r.state === "kept")
        .map((r) => ({ id: r.id, command: db.run(r.id)?.command ?? "", for: r.for })),
    );
    const [running, last] = [db.openRuns(), db.lastRuns(10)];
    return {
      ...{ accounts, hands, kept, broken: db.broken(), running, last, waiting: waiting() },
      ...(live ? { live } : {}),
    };
  }
  async function down(o: Extract<ToDaemon, { t: "down" }>): Promise<FromDaemon> {
    const { accounts, mistake } = await everyAccount();
    if (mistake && accounts.length === 0) throw new Error(mistake);
    const own = (await readAccounts(configDir()).catch(() => [])).flatMap((a) => (isCloud(a) ? [] : [a]));
    const its = own.find((a) => [a.name, a.host, ownName(a)].includes(o.name ?? ""));
    const mine = its ?? (accounts.length === 0 && !o.name ? own[0] : undefined);
    if (mine)
      throw new Error(
        `${mine.host} is your own machine, so there is nothing to delete. To remove heatpipe from it: heatpipe remove ${mine.name}`,
      );
    if (accounts.length === 0) throw new Error("heatpipe didn't create this machine, so it won't delete it.");
    if (!o.name && db.machines().length > 1)
      throw new Error(
        `Which one? ${db
          .machines()
          .map((m, _, all) => (isMore(m, all) ? `${m.name} (extra)` : m.name))
          .join(", ")}`,
      );
    const of = o.name && db.machine(o.name)?.account;
    let best: FromDaemon | null = null;
    for (const a of of ? accounts.filter((x) => x.name === of) : accounts) {
      const got = await (await keeperFor(a, true)).down(o);
      best = { t: "down", ...got };
      if (got.ok || got.busy || got.stray || db.machine(o.name ?? "")) break;
    }
    if (!best) throw new Error(`The account of ${o.name} is no longer in the configuration.`);
    return best;
  }

  async function rebuild(name?: string): Promise<FromDaemon> {
    const accounts = (await cloudAccounts()).filter((a) => !name || a.name === name);
    if (accounts.length !== 1)
      throw new Error(
        accounts.length === 0
          ? "There is no cloud account with that name."
          : `Which account? ${accounts.map((a) => a.name).join(", ")}`,
      );
    return { t: "down", ...(await (await keeperFor(accounts[0]!, true)).rebuild()) };
  }

  /** A machine that is ready for the command's project. */
  async function give(command: Command, say: Say): Promise<FromDaemon> {
    const { need } = command;
    for (;;) {
      const c = await roomFor(command, await giveMachine(command, say), say);
      if (!c) continue;
      const projects = seen.get(c.name) ?? new Map<string, string>();
      seen.set(c.name, projects.set(need.project.key, need.dir));
      const base = await firstBase(c, need);
      const got: FromDaemon = { t: "machine", name: c.name, socket: c.socket, account: command.account };
      if (!base) return got;
      // (one that has stood in the queue has nowhere else to go by now)
      if (need.patience !== undefined && !command.isQueued) return LATER;
      say(base.about);
      base.hear.add(say);
      const how = await Promise.race([base.done, command.wire.closed]);
      base.hear.delete(say);
      if (how !== "lost") return got;
      Object.assign(command, { machine: null, isIn: false }); // (it went away meanwhile)
    }
  }
  const LATER: FromDaemon = { t: "later", message: "no machine is ready for this project yet" };
  /** The same for a command that waits only so long. What it asked for comes all the same, for the next one. */
  async function giveSoon(command: Command, patience: number, say: Say): Promise<FromDaemon> {
    const start = performance.now();
    let isQuiet = patience === 0;
    const ready = give(command, (line, step, queued) => {
      if (!isQuiet) say(line, step, queued);
    });
    const tooLong = async () => {
      const how = await expected(command.need);
      if (how === "refused") return ready; // (which says why)
      if (how === "long") isQuiet = true;
      // (a moment in any case, for what is up to be handed over)
      const wait = Math.max(how === "long" ? 0 : patience, how === "up" ? 1000 : 50);
      await Bun.sleep(start + wait - performance.now());
      const isInLine = command.isQueued || queue.has(command.id);
      return isInLine && patience > 0 ? ready : LATER;
    };
    return Promise.race([ready, tooLong()]).finally(() => {
      isQuiet = true;
      ready.catch(() => {});
    });
  }
  async function expected(need: Need): Promise<"up" | "soon" | "long" | "refused"> {
    const may = await accountsOf(need);
    for (const [i, { account, maxMs }] of may.entries()) {
      if (isCloud(account)) return (await keeperFor(account, false)).expect(maxMs);
      const c = contacts.get(ownName(account));
      if (c?.isUp) return "up";
      if (!c || !isAway.has(c.name) || i === may.length - 1) return "soon";
    }
    return "soon";
  }
  /** The accounts a command may use that are still in the configuration, in its order. */
  async function accountsOf(need: Need): Promise<{ account: Account; maxMs: number }[]> {
    const all = await readAccounts(configDir());
    return [{ account: need.account, maxMs: need.maxMs }, ...(need.others ?? [])].flatMap(({ account, maxMs }) =>
      all.filter((a) => a.name === account).map((a) => ({ account: a, maxMs })),
    );
  }

  /** The first bases that are being built, by the machine and the project. Not by the command that came first: whoever waits may
   * leave, and the next one shouldn't have to begin again. */
  const firstBases = new Map<string, FirstBase>();
  async function firstBase(c: Contact, need: Need): Promise<FirstBase | null> {
    const { key, name } = need.project;
    const has = () => c.use?.holds.bases[key] !== undefined;
    if (!need.base || has()) return null;
    const id = `${c.name} ${key}`;
    if (!firstBases.has(id)) await c.ask(); // (what it said last may be ten seconds old)
    if (has()) return null;
    const p = await resolveProject(need.dir, configDir());
    const want = await missingBase(need.dir, p);
    const going = firstBases.get(id);
    if (going || !want) return going ?? null;
    const hear = new Set<Say>();
    const tell: Say = (line, step) => {
      for (const say of hear) say(line, step);
    };
    const build = async (): Promise<"built" | "failed" | "lost"> => {
      const start = performance.now();
      const link = await openProject(c.socket, { key, name });
      try {
        const info = await buildBaseOn(link, p, want, { log: (line) => tell(line, true) });
        tell(readyBase(info, performance.now() - start));
        return "built";
      } finally {
        link.close();
        c.renew(key);
        await c.ask(); // (what the machine holds has changed)
      }
    };
    const done = build()
      .catch((e: Error) => {
        console.error(`${key}: ${e.message}`);
        if (e instanceof LinkLostError) return "lost" as const;
        tell(e.message);
        tell("so this runs without prepared packages and caches");
        return "failed" as const;
      })
      .finally(() => firstBases.delete(id));
    const made = { about: `${aboutBase(p, want)}. This happens once and takes about a minute`, hear, done };
    firstBases.set(id, made);
    return made;
  }
  async function giveMachine(command: Command, say: Say): Promise<Contact> {
    const may = await accountsOf(command.need);
    if (may.length === 0) throw new Error(`The account ${command.need.account} is no longer in the configuration.`);
    const cloud = may.findIndex((x) => isCloud(x.account));
    command.may = cloud < 0 ? may : may.slice(0, cloud + 1);
    for (const [i, { account, maxMs }] of may.entries()) {
      Object.assign(command, { account: account.name, maxMs });
      if (isCloud(account)) return cloudMachine(command, account, maxMs, say);
      const next = may[i + 1]?.account.name;
      const c = await ownMachine(command, account, next, say);
      if (c) return c;
    }
    throw new Error("unreachable");
  }
  /** Machines of one's own that a command has waited for in vain, until they answer again. The commands after it go on at once. */
  const isAway = new Set<string>();
  /** A machine of one's own. If there is another account to go to, only if it answers soon: null says that it doesn't. */
  async function ownMachine(
    command: Command,
    a: HandAccount,
    next: string | undefined,
    say: Say,
  ): Promise<Contact | null> {
    const c = ownContact(a);
    if (c.isUp) isAway.delete(c.name);
    if (next === undefined) command.machine = c.name;
    const own = owns.get(c.name)!;
    const wasHere = c.wasUp && c.silentFor < 60_000;
    const patience = wasHere ? times().blip : times().reach;
    if (!c.isUp && !isAway.has(c.name)) c.hurry(times().getIn);
    const before = c.failures;
    let since = performance.now();
    let left = false;
    let told = false;
    /** Null: it can't be told, or not yet. */
    let there: boolean | null = null;
    if (next !== undefined && !c.isUp && !isAway.has(c.name))
      void isThere(a, patience).then((yes) => {
        there = yes ?? there;
        if (yes === null) since += times().blip - patience; // (nobody to ask but SSH itself, which takes longer)
      });
    /** Why it isn't worth waiting any longer. Null once nobody waits. */
    const inVain = async (): Promise<string | null> => {
      for (; !left; await Bun.sleep(25)) {
        const now = performance.now();
        const settling = own.settlingSince === null ? 0 : now - own.settlingSince;
        if (settling > 2000 && !told) {
          told = true;
          say(`setting up heatpipe on ${a.host}, which takes a minute or two`);
        }
        if (next === undefined) continue;
        const failed = c.failures > before ? c.failure : null; // (what went wrong earlier says nothing about now)
        if (settling > times().settleWait) return `heatpipe is still being set up on ${a.host}.`;
        if (c.isUp || settling > 0)
          since = now; // (it is there, and only has something to do first)
        else if (isAway.has(c.name)) return "";
        else if (failed instanceof BoxError && failed.isFinal) return failed.message;
        // SSH itself lets nobody in, and not because of the moment.
        else if (there && !wasHere && !(failed instanceof BoxError) && c.failures > before + 1)
          return `${failed?.message}.`;
        // It is there, but not ready: just starting, or busy, or the network is slow.
        else if (now - since > (there ? Math.max(times().getIn, patience) : patience))
          return failed instanceof BoxError ? failed.message : `${a.host} doesn't answer.`;
        else if (there && failed && now - since > 3000 && !told) {
          told = true;
          say(`waiting for ${a.host}: ${failed.message}`);
        }
      }
      return null;
    };
    const ready = c.ready(say, { firstTry: next === undefined }).then(() => null);
    const why = await Promise.race([ready, inVain(), command.wire.closed.then(() => null)]).finally(() => {
      left = true;
      ready.catch(() => {});
    });
    if (why === null) {
      command.machine = c.name;
      return c;
    }
    if (why) say(`${why.replace(/\.+$/, "")}. Using "${next}" instead.`);
    isAway.add(c.name);
    return null;
  }
  async function cloudMachine(command: Command, account: CloudAccount, maxMs: number, say: Say): Promise<Contact> {
    const token = await readToken(account.name);
    if (token) openCloud(account, token); // (says so if it is for another cloud: then no machine can be made)
    const keeper = await keeperFor(account, true);
    const w = db.watcher(account.name);
    if (w?.ok === false && db.sayOnce(`watcher ${account.name} ${new Date().toDateString()}`))
      say(`the watcher of "${account.name}" doesn't work: ${w.message}`);
    for (;;) {
      const m = (await keeper.need({ maxMs, say })) as Contact;
      command.machine = m.name;
      let left = false;
      // It may go, or turn out to be gone, while the command waits for it to answer, as on waking. Then another is needed.
      const lost = async () => {
        while (!left && keeper.isUsable(m.name)) await Bun.sleep(200);
        return "lost" as const;
      };
      const ready = m.ready(say).catch((e) => {
        if (ending || !(e instanceof StoppedError)) throw e;
        return "lost" as const;
      });
      const how = await Promise.race([ready, lost(), command.wire.closed.then(() => "left" as const)]);
      left = true;
      if (how !== "lost") return m;
    }
  }
  const NOBODY_KNOWS: Needs = { cores: null, ram: null, ms: null, longest: null, isKnown: false, seat: null };
  const NOTHING: Needs = { cores: 0, ram: 0, ms: null, longest: null, isKnown: false, seat: null };
  const needsOf = (project: string, m: { key?: string | null; rule?: string | null }): Needs =>
    m.key ? db.needs(project, { key: m.key, rule: m.rule ?? null }) : NOBODY_KNOWS;
  /** How many CPUs a machine has for a command. */
  function seatOn(machine: string): number | null {
    const c = machinesUp().find((x) => x.name === machine);
    return (c && placeOf(c).cpus) || null;
  }
  /** A machine with what runs there: the commands that were let on to it, and whatever else it says it runs, as for another laptop. */
  function placeOf(c: Contact): Place {
    const { load, runs: said = [] } = c.use ?? {};
    // (before it has said anything of it: as it was made, or as the configuration has it)
    const own = owns.get(c.name)?.account;
    const known = own ? { cpus: own.cpus, memory: (own.memory ?? 0) * 2 ** 30 } : db.machine(c.name);
    const [cpus, ram] = [load?.cores.length ?? known?.cpus ?? 0, load?.ramOf ?? known?.memory ?? 0];
    const running = new Map(said.filter((r) => r.state === "running").map((r) => [r.id, r]));
    const going = (job: Job, id: string | null): Going => {
      const r = running.get(id ?? "");
      const last = r?.load?.recent.slice(-12) ?? []; // (a minute: one second says little)
      const cores = last.length > 0 ? last.reduce((a, b) => a + b, 0) / last.length : (r?.load?.cores ?? 0);
      return { ...job, has: r?.load ? { cores, ram: r.load.ram } : null, for: r ? r.for + c.useAge : 0 };
    };
    const ours = [...commands].filter((x) => x.isIn && x.machine === c.name);
    const others = [...running.keys()].flatMap((id) => {
      if (ours.some((x) => x.run === id)) return [];
      const row = db.run(id);
      if (row?.endedAt) return []; // (since the machine said so)
      return [going({ needs: needsOf(row?.project ?? "", row ?? {}) }, id)];
    });
    return {
      ...{ name: c.name, account: c.name, cpus, ram, isUnknown: !cpus || !ram },
      others: load ? othersOn(load) : { cores: 0, ram: 0 },
      runs: [...ours.map((x) => going(x.job, x.run)), ...others],
    };
  }
  let asked = 0;
  const ownsUp = () => [...owns.keys()].flatMap((name) => contacts.get(name) ?? []).filter((c) => c.isUp);
  /** The machines of a cloud account that answer, the first one first. */
  const theirsUp = (account: string): Contact[] => {
    const up = (keepersNow.get(account)?.everyReached() ?? []) as Contact[];
    const madeAt = (c: Contact) => db.machine(c.name)?.madeAt ?? 0;
    return up.filter((c) => c.isUp).toSorted((x, y) => madeAt(x) - madeAt(y));
  };
  const machinesUp = () => [...ownsUp(), ...[...keepersNow.keys()].flatMap(theirsUp)];
  const accountOf = (machine: string) => owns.get(machine)?.account.name ?? db.machine(machine)?.account ?? "";
  /** How many minutes a command of an account would have to wait before one more machine is started for it. */
  const extraAfter = (name: string): number => {
    const its = [...commands].flatMap((x) => x.may).find((m) => m.account.name === name)?.account;
    return its && isCloud(its) ? moreOf(its).extraAfter : Number.POSITIVE_INFINITY;
  };
  const queue = makeQueue({
    places: () => machinesUp().map(placeOf),
    now: () => Date.now(),
    label: (name) => owns.get(name)?.account.host ?? (theirsUp(accountOf(name)).length > 1 ? name : "the machine"),
    options: { after: (account) => extraAfter(account) * times().minute, minute: times().minute },
    start: (account, ms) => void startOne(account, ms),
  });
  /** How a command would fare that isn't there yet, on each machine that is up. */
  function wouldBe(c: { project: string; key: string; rule: string | null }): Pick<Status, "would" | "unready"> {
    const needs = needsOf(c.project, c);
    const would = machinesUp().map((x) => {
      const w = queue.would({ needs }, placeOf(x));
      return [x.name, w && roomOf(w)] as const;
    });
    const isUnready = (x: Contact) => {
      const id = `${x.name} ${c.project}`;
      return x.use?.holds.bases[c.project] === undefined && (readying.has(id) || unfit.has(id));
    };
    return {
      would: Object.fromEntries(would),
      unready: ownsUp()
        .filter(isUnready)
        .map((x) => x.name),
    };
  }
  /** Another machine of one's own, by it and the project: being made ready for that, or why it can't be. */
  const readying = new Set<string>();
  const unfit = new Map<string, { why: string; at: number; isSaid: boolean }>();
  /** Those where the project's own first command does what there is to do. */
  const isFine = new Set<string>();
  const isReadyFor = (c: Contact, { base, project }: Need) =>
    !base || c.use?.holds.bases[project.key] !== undefined || isFine.has(`${c.name} ${project.key}`);
  /** Has a machine that could take commands of this project as well build its base, while nobody waits for that. */
  async function makeReady(c: Contact, need: Need): Promise<void> {
    const id = `${c.name} ${need.project.key}`;
    const last = unfit.get(id);
    if (readying.has(id) || firstBases.has(id) || (last && performance.now() - last.at < AGAIN_FIT)) return;
    readying.add(id);
    try {
      const p = await resolveProject(need.dir, configDir());
      const want = await missingBase(need.dir, p);
      if (want) await buildNow(c, p, want, { isTrial: true });
      else isFine.add(id);
      unfit.delete(id);
    } catch (e) {
      if (!(e instanceof LinkLostError))
        unfit.set(id, { why: (e as Error).message, at: performance.now(), isSaid: false });
    } finally {
      readying.delete(id);
      queue.look();
    }
  }
  /** While a command waits: gets in touch with the others of one's own that it may go to, and has them made ready. */
  function bringOthers(command: Command, first: Contact): void {
    for (const { account } of command.may) {
      if (isCloud(account) || ownName(account) === first.name) continue;
      const c = ownContact(account);
      if (c.isUp && !isReadyFor(c, command.need)) void makeReady(c, command.need).catch(console.error);
      const no = unfit.get(`${c.name} ${command.need.project.key}`);
      if (!no || no.isSaid) continue;
      no.isSaid = true;
      command.tell?.(`${account.host} can't be used for this project at the moment: ${no.why}`);
    }
  }
  /** One that was there a moment ago, and doesn't answer now. */
  function isBlinking(name: string, account: Account): boolean {
    if (isCloud(account)) return !theirsUp(account.name).some((c) => c.name === name) && keepersNow.get(account.name)!.isUsable(name); // biome-ignore format: a line
    const c = contacts.get(name);
    return Boolean(c?.wasUp && !c.isUp && c.silentFor < times().blip);
  }
  /** Where a command may go at this moment, and which account could start a machine for it. `first`: the one it was given, which is made ready
   * for its project while it waits. */
  function whereTo(command: Command, first: Contact): { may: string[]; starts: string[] } {
    if (command.need.builds) return { may: [first.name], starts: [] };
    const may = command.may.flatMap(({ account, maxMs }): string[] => {
      if (isCloud(account)) {
        const keeper = keepersNow.get(account.name);
        return theirsUp(account.name).flatMap((c) => (keeper?.isUsable(c.name, maxMs) ? [c.name] : []));
      }
      const c = contacts.get(ownName(account));
      return c?.isUp && (c === first || isReadyFor(c, command.need)) ? [c.name] : [];
    });
    // One that can't be reached for a moment comes back, mostly, and until then nobody can tell how long the wait is: no time to spend money.
    const isShaky = command.may.some(({ account }) =>
      isCloud(account)
        ? keepersNow.has(account.name) && db.machines(account.name).some((m) => isBlinking(m.name, account))
        : isBlinking(ownName(account), account),
    );
    const starts = command.may.flatMap(({ account }) => (isCloud(account) && mayStart(account) ? [account.name] : []));
    return { may, starts: isShaky ? [] : starts };
  }
  /** Accounts that a machine is being started in because others are full, and when one was last asked for in vain. */
  const starting = new Set<string>();
  const refusedAt = new Map<string, number>();
  function mayStart(a: CloudAccount): boolean {
    if (starting.has(a.name)) return true; // (it is on its way)
    if (performance.now() - (refusedAt.get(a.name) ?? Number.NEGATIVE_INFINITY) < ASK_AGAIN * times().minute)
      return false;
    if (existsSync(offFile())) return false;
    // (one that is coming anyway is that one more. All others count, also one that is just going: each costs money)
    const there = db.machines(a.name);
    return there.some((m) => m.state === "starting") || there.length < moreOf(a).maxMachines;
  }
  async function startOne(name: string, ms: number | null): Promise<void> {
    if (starting.has(name)) return;
    starting.add(name);
    const tell = (line: string) => {
      for (const x of commands) if (queue.has(x.id) && x.may.some((m) => m.account.name === name)) x.tell?.(line);
    };
    const because = ms === null ? "nobody can tell how long the wait would be" : `the wait would be ${howLong(ms)}`;
    try {
      const account = (await cloudAccounts()).find((a) => a.name === name);
      if (!account) return;
      const maxMs = Math.max(
        ...[...commands].flatMap((x) => x.may).map((m) => (m.account.name === name ? m.maxMs : 0)),
      );
      await (await keeperFor(account, true)).more({ maxMs, say: (line) => tell(`${line}, because ${because}`) });
    } catch (e) {
      refusedAt.set(name, performance.now());
      tell(`no machine could be started in "${name}": ${(e as Error).message}`);
    } finally {
      starting.delete(name);
      queue.look();
    }
  }
  /** The machine that has room for the command, which waits until one has. Null: the one it was given went, or can't be reached for a while. */
  async function roomFor(command: Command, first: Contact, say: Say): Promise<Contact | null> {
    if (!commands.has(command)) return first; // (it left. What it asked for comes all the same, for the next one)
    const { id, since, job, need, account, maxMs } = command;
    let left = false;
    command.tell = (line) => {
      command.isQueued = true;
      say(line, false, true);
    };
    const gone = async () => {
      const keeper = first.name.startsWith("host:") ? null : keepersNow.get(account);
      while (!left && (keeper ? keeper.isUsable(first.name, maxMs) : first.silentFor < times().blip)) {
        if (queue.of(id)) bringOthers(command, first);
        await Bun.sleep(200);
      }
      return null;
    };
    const given = queue.wait(
      { id, since, ...job, isNow: need.shell || need.builds, where: () => whereTo(command, first) },
      {
        say: command.tell,
        take(place) {
          const its = accountOf(place);
          const most = command.may.find((m) => m.account.name === its)?.maxMs ?? maxMs;
          Object.assign(command, { isIn: true, machine: place, account: its, maxMs: most });
        },
      },
    );
    const got = await Promise.race([given, gone(), command.wire.closed.then(() => first.name)]);
    left = true;
    queue.leave(id);
    command.tell = null;
    const c = got === null || got === first.name ? first : ((await contactFor(got)) as Contact | null);
    if (got === null || c === null) {
      command.isIn = false;
      return null;
    }
    // (another one may still have the runner of an earlier version)
    if (c !== first) await Promise.race([c.ready(say).catch(() => {}), command.wire.closed]);
    return c;
  }
  /** For a command that has a run on this machine: waits for as long as the machine would. */
  async function giveAgain(command: Command, name: string): Promise<FromDaemon> {
    command.machine = name;
    const start = performance.now();
    let left = false;
    void command.wire.closed.then(() => {
      left = true;
    });
    for (;;) {
      const c = await contactFor(name);
      if (c?.silentFor === 0) return { t: "machine", name, socket: c.socket };
      const ours = name.startsWith("heatpipe-");
      if (ours && !db.machine(name)) throw new GoneError(epitaph(name));
      if (!ours && (c?.silentFor ?? performance.now() - start) > times().lost) throw new GoneError();
      if (left) throw new GoneError(); // (nobody is there to hear it)
      await Promise.race([Bun.sleep(100), command.wire.closed]);
    }
  }
  /** What to tell a command whose machine is gone. */
  function epitaph(name: string): string | undefined {
    const { why, heardAt } = db.gone(name) ?? { why: "unknown", heardAt: null };
    if (heardAt !== null && Date.now() - heardAt >= times().lost) return undefined; // (GoneError says it)
    const how = why === "asked to" ? "was deleted by heatpipe down" : "disappeared";
    return `The machine ${how} during the run. heatpipe doesn't run the command again automatically, because it may already have changed something elsewhere.`;
  }

  /** The folders whose projects had a command on a machine, by the machine's name and the project's key. */
  const seen = new Map<string, Map<string, string>>();
  const freshening = new Set<string>();
  /** Has a machine that nobody uses at the moment build the bases that have changed: main moved, or the configuration did. */
  async function freshen(c: Contact): Promise<void> {
    // (an extra one goes in a moment, unsaved, and all of that with it)
    const e = db.machine(c.name);
    if (e && isMore(e, db.machines())) return;
    const free = () => c.isUp && c.use && !c.use.inUse && !c.use.building && !isWaitedFor(c.name);
    if (freshening.has(c.name) || !free() || c.use!.idleFor < times().quiet) return;
    freshening.add(c.name);
    try {
      for (const [key, dir] of seen.get(c.name) ?? []) {
        if (!free()) return;
        const p = await resolveProject(dir, configDir()).catch(() => null); // (the folder may be gone)
        const want = p && (await mainBase(dir, p));
        if (!want || c.use!.holds.bases[key] === want.id) continue;
        if (db.isBroken(key, want.id) || firstBases.has(`${c.name} ${key}`)) continue;
        await buildNow(c, p, want);
      }
    } finally {
      freshening.delete(c.name);
    }
  }
  /** `isTrial`: it may be this machine that can't, so it throws, and nothing is noted against the project. */
  async function buildNow(c: Contact, p: Resolved, want: MainBase, o: { isTrial?: boolean } = {}): Promise<void> {
    const link = await openProject(c.socket, { key: p.key, name: p.project.name });
    console.error(`${new Date().toISOString()} ${c.name}: building a new base for ${p.key}, ${want.id}`);
    try {
      await buildBaseOn(link, p, want, { quiet: true, isTrial: o.isTrial, log: () => {} });
    } catch (e) {
      console.error(`${p.key}: ${(e as Error).message}`);
      if (o.isTrial) throw e;
    } finally {
      link.close();
      await c.ask(); // (what the machine holds has changed)
    }
  }

  /** Waits until this version's commands are done, so that a daemon that says other things can take over. */
  async function outlive(say: (line: string) => void): Promise<void> {
    let told = "";
    while (commands.size > 0) {
      const text = db.openRuns().map((r) => r.command)[0];
      const line = `an earlier version of heatpipe is still running ${text ? `"${text}"` : "a command"}. Waiting for it to finish.`;
      if (told !== line) say(line);
      told = line;
      await Promise.race([changed.promise, Bun.sleep(1000)]);
    }
  }

  const server = serveWires<ToDaemon, FromDaemon>(daemonSocket(), (w) => void serve(w).catch(console.error));
  // Machines that an earlier daemon made are looked after from the start.
  const tend = async () => {
    const unfinished = db.images().filter((i) => i.state === "saving");
    const names = new Set([...db.machines(), ...unfinished].map((x) => x.account));
    if (names.size === 0) return;
    const { accounts, mistake } = await everyAccount();
    if (mistake) complain("config.toml", mistake);
    // Side by side: what one waits for, or lacks, is nothing to the others.
    await Promise.all(accounts.filter((a) => names.has(a.name)).map(tendOne));
  };
  /** Asks the watchers of accounts with a machine once a day, since one could stop working without a sound. */
  const asking = new Set<string>();
  async function askWatchers(): Promise<void> {
    for (const account of new Set(db.machines().map((m) => m.account))) {
      const w = db.watcher(account);
      if (!w || asking.has(account) || Math.abs(Date.now() - w.askedAt) < times().askWatcher) continue;
      asking.add(account);
      try {
        const key = await readToken(keyName(account));
        const now = await askWatcher(w.url, key ?? "");
        // (when it couldn't be asked, what it said last stands, and the next try is in an hour)
        const askedAt = now.ok === null ? Date.now() - times().askWatcher + times().askWatcher / 24 : Date.now();
        db.setWatcher(account, {
          url: w.url,
          ok: now.ok ?? w.ok,
          message: now.ok === null ? w.message : now.message,
          askedAt,
        });
        if (now.ok === false) notify(`heatpipe's watcher of "${account}" doesn't work`, `${now.message}`);
      } finally {
        asking.delete(account);
      }
    }
  }
  const failedAt = new Map<string, number>();
  async function tendOne(a: CloudAccount): Promise<void> {
    if (performance.now() - (failedAt.get(a.name) ?? Number.NEGATIVE_INFINITY) < 10_000) return;
    try {
      const inTrouble = (await keeperNow(a.name))?.isInTrouble ?? false;
      if (inTrouble) failedAt.set(a.name, performance.now()); // (so that the keychain isn't asked twice a second)
      await (await keeperFor(a, inTrouble)).tick();
    } catch (e) {
      failedAt.set(a.name, performance.now());
      complain(a.name, (e as Error).message);
    }
  }
  const complaints = new Map<string, { text: string; at: number }>();
  /** Once an hour to the person, since a machine may be costing money meanwhile. */
  function complain(what: string, text: string): void {
    const last = complaints.get(what);
    if (last?.text === text && Date.now() - last.at < 3_600_000) return;
    complaints.set(what, { text, at: Date.now() });
    if (db.machines().length > 0) notify("heatpipe needs your attention", text);
    else console.error(text);
  }
  /** Deletes what nobody uses, while there is still a network. */
  const leaving = async () => {
    const every = await Promise.all([...keepers.keys()].map(keeperNow));
    await Promise.all(every.map((k) => k?.leaving()));
  };
  let sleeping: ReturnType<typeof watchSleep> | null = null;
  let tending = false;
  const all = async (): Promise<Contact[]> => {
    const theirs = await Promise.all([...keepers.keys()].map(keeperNow));
    return [...contacts.values(), ...theirs.flatMap((k) => (k ? (k.everyReached() as Contact[]) : []))];
  };
  /** What each machine said last, and which of its minutes were the newest then. */
  const noted = new Map<string, { use: Use; newest: number }>();
  /** Writes the minutes it has had to the record, whoever was the daemon then. */
  async function noteMinutes(): Promise<void> {
    for (const { name, use } of await all()) {
      const last = noted.get(name);
      if (!use || use === last?.use) continue;
      const newest = use.load?.minutes.at(-1)?.n ?? -1;
      noted.set(name, { use, newest });
      if (use.load && newest !== (last?.newest ?? -1)) db.addMinutes(name, use.load, Date.now());
    }
  }
  /** What was written last for a desktop, and when. */
  let shown: { is: Glance; text: string; at: number } | null = null;
  let showing = false;
  /** Keeps the file up to date that a desktop's bar watches, so that nothing has to ask again and again. It is worked out from what is
   * known here anyway, and while no machine is up nothing is worked out and nothing written. */
  async function show(): Promise<void> {
    const isQuiet =
      db.machines().length + db.openRuns().length === 0 && ![...commands].some((c) => c.waitsSince !== null);
    if (showing || (isQuiet && shown?.is.state === "none")) return;
    showing = true;
    try {
      const { glance, steady } = await import("../status/glance.ts");
      const theirs = await Promise.all([...keepers.keys()].map(keeperNow));
      const accounts: Status["accounts"] = theirs.flatMap((k) => (k ? [{ ...k.known(), watcher: null }] : []));
      for (const name of new Set(db.machines().map((m) => m.account))) {
        if (accounts.some((a) => a.account === name)) continue;
        const error = complaints.get(name)?.text;
        if (!error) return; // (its keeper is on its way)
        accounts.push({ account: name, error });
      }
      const hands = [...contacts.values()].map((c) => ({ name: c.name, up: c.isUp, use: c.use }));
      const rest = { hands, broken: [], kept: [], running: db.openRuns(), last: [], waiting: waiting() };
      const is = steady(glance({ accounts, ...rest }, Date.now()), shown?.is);
      const text = JSON.stringify(is);
      // While a machine is up a reader has to see that the daemon is still there.
      const isOld = is.state !== "none" && performance.now() - (shown?.at ?? 0) > times().here;
      if (text === shown?.text && !isOld) return;
      shown = { is, text, at: performance.now() };
      const file = glanceFile();
      const part = `${file}.${process.pid}`;
      writeFileSync(part, JSON.stringify({ ...is, at: Date.now() }), { mode: 0o600 });
      chmodSync(part, 0o600); // (a command can have a password in it)
      renameSync(part, file);
    } finally {
      showing = false;
    }
  }
  /** The check does it too, but there is none where there is no systemd. */
  let sweptAt = Number.NEGATIVE_INFINITY;
  async function sweep(): Promise<void> {
    if (performance.now() - sweptAt < 3_600_000) return;
    sweptAt = performance.now();
    const { keepOutput: keep } = await readSettings(configDir()).catch(() => ({ keepOutput: true }));
    await sweepOutput({ stateRoot: stateRoot(), now: Date.now(), keep });
  }
  let freshenedAt = 0;
  const clock = setInterval(() => {
    if (performance.now() - freshenedAt > Math.min(times().quiet, 15_000)) {
      freshenedAt = performance.now();
      void all().then((cs) => cs.map((c) => freshen(c).catch(console.error)));
    }
    void reap().catch(console.error);
    void noteMinutes().catch(console.error);
    void show().catch(console.error);
    void sweep().catch(console.error);
    if (queue.size > 0) queue.look();
    void askWatchers().catch(console.error);
    if (!tending) {
      tending = true;
      // (a delete can take a minute: the other accounts aren't held up by it for longer than one round)
      tend()
        .catch((e) => complain("the daemon", (e as Error).message))
        .finally(() => {
          tending = false;
        });
    }
    const up = db.machines().length > 0 || db.images().some((i) => i.state === "saving");
    if (up && !sleeping) sleeping = watchSleep({ leaving, back: () => {} });
    if (!up && sleeping) {
      sleeping.stop();
      sleeping = null;
    }
    const idle = commands.size === 0 && db.openRuns().length === 0 && !up;
    if (idle && performance.now() - usedAt > times().alone) stop();
  }, 500);
  function stop(): void {
    ending = true;
    leavingOwn.abort();
    clearInterval(clock);
    sleeping?.stop();
    server.stop();
    for (const c of contacts.values()) c.stop();
    for (const k of keepers.values()) void k.then((x) => x.keeper.stop()).catch(() => {});
    ended.resolve();
  }
  // systemd says so at logout and shutdown.
  process.on("SIGTERM", () => void Promise.race([leaving().catch(console.error), Bun.sleep(3000)]).then(stop));
  await ended.promise;
}
