import path from "node:path";
import { times } from "../shared/times.ts";
import { serveWires, type Wire } from "../shared/wire.ts";
import { type Account, readAccounts } from "./config.ts";
import { type Contact, contact } from "./contact.ts";
import { openDb } from "./db.ts";
import type { FromDaemon, Need, ToDaemon } from "./messages.ts";
import { configDir, socketDir, stateRoot } from "./places.ts";
import { processStart } from "./process.ts";
import { GoneError } from "./run.ts";
import { version } from "./version.ts";

/** Where the daemon listens. */
export const daemonSocket = () => path.join(socketDir(), "daemon.sock");
const isAlive = (p: { pid: number; start: string }) => processStart(p.pid) === p.start;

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

  /** A machine someone made by hand goes by its account and host. */
  const handName = (account: string, host: string) => `host:${account}:${host}`;
  function handContact(account: Account, host: string): Contact {
    const name = handName(account.name, host);
    let c = contacts.get(name);
    if (!c) {
      const here = () => ({
        busy: [...commands].some((x) => x.machine === name),
        idle: times().idle,
        lost: times().lost,
        watcher: false,
      });
      c = contact({ host, sshConfig: account.sshConfig }, { name, here });
      contacts.set(name, c);
    }
    return c;
  }
  async function contactFor(name: string): Promise<Contact | null> {
    const there = contacts.get(name);
    if (there) return there;
    const [kind, accountName, ...host] = name.split(":");
    const account = (await readAccounts(configDir()).catch(() => [])).find((a) => a.name === accountName);
    return kind === "host" && account ? handContact(account, host.join(":")) : null;
  }

  /** Cancels the runs whose command is gone, however it went and whoever was the daemon then. */
  let reaping = false;
  async function reap(): Promise<void> {
    if (reaping) return;
    reaping = true;
    try {
      for (const r of db.openRuns()) {
        if (processStart(r.pid) === r.pidStart) continue;
        const c = await contactFor(r.machine);
        const forgotten = Date.now() - r.at > 24 * 3_600_000;
        if (c?.isUp ? await c.cancel(r.id) : !c || forgotten) db.endRun(r.id, { code: null, at: Date.now() });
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
        else if (msg.t === "status") {
          const machines = [...contacts.values()].map((c) => ({ name: c.name, up: c.isUp, use: c.use }));
          await wire.send({ t: "status", status: { machines } });
        } else if (msg.t === "down") {
          await wire.send({ t: "refused", message: "heatpipe didn't make this machine, so it doesn't delete it." });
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

  async function give(command: Command, say: (line: string) => void): Promise<FromDaemon> {
    const { need } = command;
    const account = (await readAccounts(configDir())).find((a) => a.name === need.account);
    if (!account) throw new Error(`There is no account ${need.account} in the configuration any more.`);
    const c = handContact(account, need.host ?? account.host);
    command.machine = c.name;
    await Promise.race([c.ready(say, { firstTry: true }), command.wire.closed]);
    return { t: "machine", name: c.name, socket: c.socket };
  }
  /** For a command that has a run on this machine: waits for as long as the machine would. */
  async function giveAgain(command: Command, name: string): Promise<FromDaemon> {
    command.machine = name;
    const c = await contactFor(name);
    if (!c) throw new GoneError();
    let left = false;
    void command.wire.closed.then(() => {
      left = true;
    });
    while (!c.isUp) {
      const patience = times().lost - (performance.now() - (c.downSince ?? performance.now()));
      if (patience <= 0) throw new GoneError();
      await Promise.race([c.up(), Bun.sleep(Math.min(patience, 1000)), command.wire.closed]);
      if (left) throw new GoneError(); // (nobody is there to hear it)
    }
    return { t: "machine", name, socket: c.socket };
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
  const clock = setInterval(() => {
    void reap().catch(console.error);
    const idle = commands.size === 0 && db.openRuns().length === 0;
    if (idle && performance.now() - usedAt > times().alone) stop();
  }, 500);
  function stop(): void {
    clearInterval(clock);
    server.stop();
    for (const c of contacts.values()) c.stop();
    ended.resolve();
  }
  process.on("SIGTERM", stop);
  await ended.promise;
}
