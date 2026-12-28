import path from "node:path";
import { realClock, times } from "../shared/times.ts";
import { serveWires, type Wire } from "../shared/wire.ts";
import { archiveLink, type MainBase, mainBase, requestBase } from "./base.ts";
import { type CloudAccount, type HandAccount, isCloud, type Resolved, readAccounts, resolveProject } from "./config.ts";
import { type Contact, contact } from "./contact.ts";
import { openDb } from "./db.ts";
import { digitalOcean } from "./digitalocean.ts";
import { type Keeper, makeKeeper } from "./keeper.ts";
import { openProject } from "./link.ts";
import { ownKey } from "./make.ts";
import type { FromDaemon, Need, Status, ToDaemon } from "./messages.ts";
import { configDir, laptopId, socketDir, stateRoot } from "./places.ts";
import { processStart } from "./process.ts";
import type { MachineEntry } from "./rules.ts";
import { GoneError } from "./run.ts";
import { settle } from "./settle.ts";
import { watchSleep } from "./sleep.ts";
import { readToken } from "./token.ts";
import { fresh } from "./userdata.ts";
import { version } from "./version.ts";

/** Where the daemon listens. */
export const daemonSocket = () => path.join(socketDir(), "daemon.sock");
const isAlive = (p: { pid: number; start: string }) => processStart(p.pid) === p.start;

/** On the desktop, if there is one. The commands say it too. */
function notify(title: string, text: string): void {
  console.error(`${title}: ${text}`);
  const show = Bun.which("notify-send");
  if (show)
    Bun.spawn([show, "-a", "heatpipe", "-u", "critical", title, text], { stdio: ["ignore", "ignore", "ignore"] });
}

type Command = { wire: Wire<ToDaemon, FromDaemon>; need: Need; machine: string | null };

/** One per user: keeps in touch with the machines, knows which commands need one, and cancels what a killed command left. It
 * ends by itself when there is nothing left to do. Resolves then. */
export async function runDaemon(): Promise<void> {
  const db = openDb(stateRoot());
  const me = { pid: process.pid, start: processStart(process.pid)! };
  if (!db.becomeDaemon(me, isAlive)) return;
  const own = version();
  const ended = Promise.withResolvers<void>();
  const contacts = new Map<string, Contact>();
  const commands = new Set<Command>();
  let usedAt = performance.now();
  let changed = Promise.withResolvers<void>();
  const change = () => {
    changed.resolve();
    changed = Promise.withResolvers();
  };

  const isWaitedFor = (name: string) => [...commands].some((x) => x.machine === name);

  /** One for each account on a cloud, from when it is first needed. */
  const keepers = new Map<string, Promise<Keeper>>();
  function keeperFor(account: CloudAccount): Promise<Keeper> {
    const there = keepers.get(account.name);
    if (there) return there;
    const made = (async () => {
      const token = await readToken(account.name);
      if (!token)
        throw new Error(`There is no cloud token for the account "${account.name}". Run heatpipe init in a terminal.`);
      const [key, id] = await Promise.all([ownKey(stateRoot()), laptopId()]);
      const cloud = digitalOcean(token);
      let keys: Promise<string> | null = null;
      return makeKeeper(account, {
        ...{ cloud, db, clock: realClock, tag: `heatpipe-${id}`, fresh, isWaitedFor, notify },
        async keys() {
          keys ??= cloud.addKey("heatpipe", key.public);
          keys.catch(() => {
            keys = null;
          });
          return [await keys];
        },
        reach: (e, giveUp) => reach(account, e, key.file, giveUp),
      });
    })();
    keepers.set(account.name, made);
    made.catch(() => keepers.delete(account.name));
    return made;
  }
  async function reach(a: CloudAccount, e: MachineEntry, keyFile: string, giveUp: AbortSignal): Promise<Contact> {
    const { name, hostKey } = e;
    const to = { name, address: e.address!, hostKey, keyFile };
    await settle(to, giveUp);
    const idle = a.idleMinutes * times().minute;
    const c = contact(to, {
      name,
      here: () => ({ busy: isWaitedFor(name), idle, lost: times().lost, watcher: false }),
    });
    giveUp.addEventListener("abort", () => c.stop(), { once: true });
    await c.up();
    return c;
  }
  const cloudAccounts = async () => (await readAccounts(configDir())).filter(isCloud);
  /** The keeper of the account a machine of heatpipe's is in. */
  async function keeperOf(name: string): Promise<Keeper | null> {
    const e = db.machine(name);
    const account = e && (await cloudAccounts()).find((a) => a.name === e.account);
    return account ? keeperFor(account) : null;
  }

  /** A machine someone made by hand goes by its account and host. */
  const handName = (account: string, host: string) => `host:${account}:${host}`;
  function handContact(account: HandAccount, host: string): Contact {
    const name = handName(account.name, host);
    let c = contacts.get(name);
    if (!c) {
      const here = () => ({
        busy: isWaitedFor(name),
        idle: times().idle,
        lost: times().lost,
        watcher: false,
      });
      c = contact({ host, sshConfig: account.sshConfig }, { name, here });
      contacts.set(name, c);
    }
    return c;
  }
  type Reachable = Pick<Contact, "name" | "socket" | "silentFor" | "cancel">;
  /** The machine a command had, if it is still there and can be reached at this moment. */
  async function contactFor(name: string): Promise<Reachable | null> {
    const there = contacts.get(name);
    if (there) return there;
    if (!name.startsWith("host:")) return ((await keeperOf(name))?.reachedOne(name) as Contact | null) ?? null;
    const [kind, accountName, ...host] = name.split(":");
    const account = (await readAccounts(configDir()).catch(() => [])).find((a) => a.name === accountName);
    return kind === "host" && account && !isCloud(account) ? handContact(account, host.join(":")) : null;
  }

  /** Cancels the runs whose command is gone, however it went and whoever was the daemon then. */
  let reaping = false;
  async function reap(): Promise<void> {
    if (reaping) return;
    reaping = true;
    try {
      for (const r of db.openRuns()) {
        if (processStart(r.pid) === r.pidStart) continue;
        const c = await contactFor(r.machine).catch(() => null);
        const gone = r.machine.startsWith("heatpipe-") && !db.machine(r.machine);
        const forgotten = Date.now() - r.at > 24 * 3_600_000;
        if (c?.silentFor === 0 ? await c.cancel(r.id) : gone || forgotten)
          db.endRun(r.id, { code: null, at: Date.now() });
      }
    } finally {
      reaping = false;
    }
  }

  async function serve(wire: Wire<ToDaemon, FromDaemon>): Promise<void> {
    let command: Command | null = null;
    const say = (line: string) => void wire.send({ t: "log", line });
    const pidOf = () => ({ pid: command!.need.who.pid, pidStart: command!.need.who.start });
    await wire.send({ t: "hello", pid: me.pid });
    try {
      for await (const { msg } of wire.frames()) {
        usedAt = performance.now();
        if (msg.t === "need" || msg.t === "again") {
          command ??= { wire, need: msg, machine: null };
          if (msg.who.version !== own) {
            await outlive(say);
            return stop();
          }
          commands.add(command);
          const gave = await (msg.t === "need" ? give(command, say) : giveAgain(command, msg.machine)).catch(
            (e): FromDaemon =>
              e instanceof GoneError ? { t: "gone", message: e.message } : { t: "refused", message: e.message },
          );
          await wire.send(gave);
        } else if (msg.t === "run") {
          const { id, machine, command: text } = msg;
          db.startRun({ id, machine, project: command!.need.project.key, command: text, ...pidOf(), at: Date.now() });
        } else if (msg.t === "ended") db.endRun(msg.id, { code: msg.code, at: Date.now() });
        else if (msg.t === "status") await wire.send({ t: "status", status: await status() });
        else if (msg.t === "down") {
          const got = await down(msg).catch((e): FromDaemon => ({ t: "refused", message: e.message }));
          await wire.send(got);
        } else if (msg.t === "rebuild") {
          const got = await rebuild(msg.account).catch((e): FromDaemon => ({ t: "refused", message: e.message }));
          await wire.send(got);
        }
      }
    } finally {
      if (command) commands.delete(command);
      usedAt = performance.now();
      change();
      wire.close();
      void Bun.sleep(30).then(reap); // (a killed process may take a moment to be gone)
    }
  }

  async function status(): Promise<Status> {
    const accounts = await Promise.all(
      (await cloudAccounts()).map((a) =>
        keeperFor(a)
          .then((k) => k.status())
          .catch((e) => ({ account: a.name, error: (e as Error).message })),
      ),
    );
    await Promise.all([...contacts.values()].map((c) => c.ask()));
    const hands = [...contacts.values()].map((c) => ({ name: c.name, up: c.isUp, use: c.use }));
    const kept = (await all()).flatMap((c) =>
      (c.use?.runs ?? [])
        .filter((r) => r.state === "kept")
        .map((r) => ({ id: r.id, command: db.run(r.id)?.command ?? "", for: r.for })),
    );
    return { accounts, hands, kept, broken: db.broken(), running: db.openRuns(), last: db.lastRuns(10) };
  }
  async function down(o: Extract<ToDaemon, { t: "down" }>): Promise<FromDaemon> {
    const accounts = await cloudAccounts();
    if (accounts.length === 0) throw new Error("heatpipe didn't make this machine, so it doesn't delete it.");
    if (!o.name && db.machines().length > 1)
      throw new Error(
        `Which one? ${db
          .machines()
          .map((m) => m.name)
          .join(", ")}`,
      );
    let best: FromDaemon | null = null;
    for (const a of accounts) {
      const got = await (await keeperFor(a)).down(o);
      best = { t: "down", ...got };
      if (got.ok || got.busy || got.stray || db.machine(o.name ?? "")) break;
    }
    return best!;
  }

  async function rebuild(name?: string): Promise<FromDaemon> {
    const accounts = (await cloudAccounts()).filter((a) => !name || a.name === name);
    if (accounts.length !== 1)
      throw new Error(
        accounts.length === 0
          ? "There is no cloud account by that name."
          : `Which account? ${accounts.map((a) => a.name).join(", ")}`,
      );
    return { t: "down", ...(await (await keeperFor(accounts[0]!)).rebuild()) };
  }

  async function give(command: Command, say: (line: string) => void): Promise<FromDaemon> {
    const got = await giveMachine(command, say);
    const projects = seen.get(command.machine!) ?? new Map<string, string>();
    seen.set(command.machine!, projects.set(command.need.project.key, command.need.dir));
    return got;
  }
  async function giveMachine(command: Command, say: (line: string) => void): Promise<FromDaemon> {
    const { need } = command;
    const account = (await readAccounts(configDir())).find((a) => a.name === need.account);
    if (!account) throw new Error(`There is no account ${need.account} in the configuration any more.`);
    if (isCloud(account) && !need.host) {
      const m = await (await keeperFor(account)).need({ maxMs: need.maxMs, say });
      command.machine = m.name;
      await Promise.race([(m as Contact).ready(say), command.wire.closed]);
      return { t: "machine", name: m.name, socket: m.socket };
    }
    const c = handContact(
      isCloud(account) ? { ...account, host: "" } : account,
      need.host ?? (account as HandAccount).host,
    );
    command.machine = c.name;
    await Promise.race([c.ready(say, { firstTry: true }), command.wire.closed]);
    return { t: "machine", name: c.name, socket: c.socket };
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
    const how = why === "asked to" ? "was deleted by heatpipe down" : "went away";
    return `The machine ${how} during the run. It isn't started again by itself, since it may have changed something elsewhere.`;
  }

  /** The folders whose projects had a command on a machine, by the machine's name and the project's key. */
  const seen = new Map<string, Map<string, string>>();
  const freshening = new Set<string>();
  /** Has a machine that nobody uses at the moment build the bases that have changed: main moved, or the configuration did. */
  async function freshen(c: Contact): Promise<void> {
    const free = () => c.isUp && c.use && !c.use.inUse && !c.use.building && !isWaitedFor(c.name);
    if (freshening.has(c.name) || !free() || c.use!.idleFor < times().quiet) return;
    freshening.add(c.name);
    try {
      for (const [key, dir] of seen.get(c.name) ?? []) {
        if (!free()) return;
        const p = await resolveProject(dir, configDir()).catch(() => null); // (the folder may be gone)
        const want = p && (await mainBase(dir, p));
        if (!want || c.use!.holds.bases[key] === want.id) continue;
        if (db.broken().some((b) => b.project === key && b.base === want.id)) continue;
        await buildNow(c, p, want);
      }
    } finally {
      freshening.delete(c.name);
    }
  }
  async function buildNow(c: Contact, p: Resolved, want: MainBase): Promise<void> {
    const url = await archiveLink(p.origin, want.commit);
    const link = await openProject(c.socket, { key: p.key, name: p.project.name });
    console.error(`${new Date().toISOString()} ${c.name}: building a new base for ${p.key}, ${want.id}`);
    try {
      await requestBase(link, { ...want, url, quiet: true }, () => {});
      db.baseWorked(p.key);
    } catch (e) {
      const { message } = e as Error;
      console.error(`${p.key}: ${message}`);
      // If the connection went with it, that says nothing about the base.
      if (c.isUp && !/went away|connection/.test(message)) db.baseBroke(p.key, want.id, message);
    } finally {
      link.close();
      await c.ask(); // (what the machine holds has changed)
    }
  }

  /** Waits until this version's commands are done, so that another version's daemon can take over. */
  async function outlive(say: (line: string) => void): Promise<void> {
    let told = "";
    while (commands.size > 0) {
      const text = db.openRuns().map((r) => r.command)[0];
      const line = `an earlier version of heatpipe is still running ${text ? `"${text}"` : "a command"}. This waits for it.`;
      if (told !== line) say(line);
      told = line;
      await Promise.race([changed.promise, Bun.sleep(1000)]);
    }
  }

  const server = serveWires<ToDaemon, FromDaemon>(daemonSocket(), (w) => void serve(w).catch(console.error));
  // Machines that an earlier daemon made are looked after from the start.
  const tend = async () => {
    const unfinished = db.images().filter((i) => i.state === "saving");
    for (const name of new Set([...db.machines(), ...unfinished].map((x) => x.account))) {
      const account = (await cloudAccounts()).find((a) => a.name === name);
      if (account) await (await keeperFor(account)).tick();
    }
  };
  /** Deletes what nobody uses, while there is still a network. */
  const leaving = async () => {
    const all = await Promise.all([...keepers.values()].map((k) => k.catch(() => null)));
    await Promise.all(all.map((k) => k?.leaving()));
  };
  let sleeping: ReturnType<typeof watchSleep> | null = null;
  let tending = false;
  let complained = "";
  const all = async (): Promise<Contact[]> => {
    const theirs = await Promise.all([...keepers.values()].map((k) => k.catch(() => null)));
    return [...contacts.values(), ...theirs.flatMap((k) => (k ? (k.everyReached() as Contact[]) : []))];
  };
  let freshenedAt = 0;
  const clock = setInterval(() => {
    if (performance.now() - freshenedAt > Math.min(times().quiet, 15_000)) {
      freshenedAt = performance.now();
      void all().then((cs) => cs.map((c) => freshen(c).catch(console.error)));
    }
    void reap().catch(console.error);
    if (!tending) {
      tending = true;
      tend()
        .catch((e) => {
          if (complained !== e.message) console.error(e.message);
          complained = e.message;
        })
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
    clearInterval(clock);
    sleeping?.stop();
    server.stop();
    for (const c of contacts.values()) c.stop();
    for (const k of keepers.values()) void k.then((x) => x.stop()).catch(() => {});
    ended.resolve();
  }
  // systemd says so at logout and shutdown.
  process.on("SIGTERM", () => void Promise.race([leaving().catch(console.error), Bun.sleep(3000)]).then(stop));
  await ended.promise;
}
