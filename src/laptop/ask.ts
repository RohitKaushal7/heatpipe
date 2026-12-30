import { openSync, realpathSync, statSync, truncateSync } from "node:fs";
import path from "node:path";
import { times } from "../shared/times.ts";
import { connectWire, type Wire } from "../shared/wire.ts";
import { daemonSocket } from "./daemon.ts";
import { openDb } from "./db.ts";
import { LinkLostError, openLink, openProject, RunnerError } from "./link.ts";
import type { FromDaemon, Need, Route, ToDaemon } from "./messages.ts";
import { stateRoot } from "./places.ts";
import { identity, whereIs } from "./process.ts";
import { type Dial, GoneError } from "./run.ts";
import { startService } from "./service.ts";
import { isElsewhere, ownCommand, speaks, version } from "./version.ts";

/** The daemon said no. `status`: the cloud did, with this. */
export class RefusedError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** No machine is ready for the project within the command's patience. */
export class LaterError extends Error {}

type Talk = { wire: Wire<FromDaemon, ToDaemon>; hear(): Promise<FromDaemon | null> };

/** The daemon, started if there is none and replaced if it hangs. */
export async function askDaemon(): Promise<Talk> {
  const start = performance.now();
  let started = false;
  for (;;) {
    const wire = await connectWire<FromDaemon, ToDaemon>(daemonSocket()).catch(() => null);
    if (wire) {
      const frames = wire.frames();
      const hear = async () => (await frames.next()).value?.msg ?? null;
      const first = await Promise.race([hear(), Bun.sleep(times().answer).then(() => "hangs" as const)]);
      if (first !== "hangs" && first?.t === "hello") return { wire, hear };
      wire.close();
      if (first === "hangs") {
        const d = openDb(stateRoot()).daemon();
        if (d && whereIs(d.pid, d.start) === "running") process.kill(d.pid, "SIGKILL");
      }
    } else if (!started) {
      if (!(await throughSystemd())) startDaemon();
      started = true;
    }
    if (performance.now() - start > 10_000 + times().answer)
      throw new Error(`heatpipe's daemon didn't start. Its log is in ${logFile()}.`);
    await Bun.sleep(10);
    if (started && performance.now() - start > 5000) started = false; // (once more)
  }
}
const logFile = () => path.join(stateRoot(), "daemon.log");

/** Where `init` installed the service. Not for a heatpipe that was told to keep its things elsewhere, as in tests. */
async function throughSystemd(): Promise<boolean> {
  const program = Bun.which("heatpipe");
  if (isElsewhere() || !program || realpathSync(program) !== realpathSync(process.execPath)) return false;
  return startService(program);
}

function startDaemon(): void {
  openDb(stateRoot()); // (makes the folder)
  const log = openSync(logFile(), "a", 0o600);
  if (statSync(logFile()).size > 1_000_000) truncateSync(logFile());
  // In a session of its own and with nothing of ours, so that it outlives this terminal.
  Bun.spawn([...ownCommand(), "daemon"], {
    cwd: "/",
    stdin: "ignore",
    stdout: log,
    stderr: log,
    detached: true,
  }).unref();
}

export type Machine = Dial & {
  /** The account whose machine it got. */
  readonly account: string;
  sending(id: string): Promise<void>;
  /** `used`: the CPU time and the memory, if the machine said. */
  ended(id: string, code: number, used?: { cpuMs?: number; ram?: number }): Promise<void>;
  close(): void;
};

/** A machine for a command, for as long as it lives. The daemon is asked for it, and asked again whenever something breaks. */
export function needMachine(
  o: Omit<Need, "who"> & {
    command: string;
    say(line: string): void;
    /** Hears each step of a base that is built. */
    step?(line: string): void;
    /** Asked when the run is sent. */
    route?(): Route | undefined;
    /** This machine and no other: it has something. */
    on?: string;
    /** Hears that a machine is there, and that it waits for room on it. */
    queued?(): void;
  },
): Machine {
  const { command, say, step, route, on, queued, ...rest } = o;
  const who = { pid: process.pid, start: identity(process.pid)!, version: version(), speaks: speaks() };
  const need: Need = { ...rest, who, command, since: Date.now() };
  let talk: Talk | null = null;
  let closed = false;
  let name = on ?? "";
  let { account } = o;
  let run = "";
  /** It stood in the queue, so a machine was there: its patience for one to start is over, also with the next daemon. */
  let wasQueued = false;

  /** Asks, and passes on what there is to say until the answer. Null if the daemon left meanwhile. */
  async function ask(msg: ToDaemon): Promise<Exclude<FromDaemon, { t: "log" }> | null> {
    if (closed) throw new Error("nobody needs the machine any more");
    talk ??= await askDaemon();
    if (await talk.wire.send(msg))
      for (;;) {
        const got = await talk.hear();
        if (!got) break;
        if (got.t !== "log") return got;
        if (got.queued) {
          wasQueued = true;
          queued?.();
        }
        if (got.step) step?.(got.line);
        else say(got.line);
      }
    talk = null;
    return null;
  }
  const told = async () =>
    void (run && (await talk?.wire.send({ t: "run", id: run, machine: name, command, route: route?.() })));

  return {
    get account() {
      return account;
    },
    async first() {
      const start = performance.now();
      for (let tries = 0; ; tries++) {
        const got = await ask(
          on
            ? { t: "again", machine: on, ...need }
            : { t: "need", ...need, ...(wasQueued ? { patience: undefined } : {}) },
        );
        if (got?.t === "gone") throw new GoneError(got.message);
        if (got?.t === "refused") throw new RefusedError(got.message, got.status);
        if (got?.t === "later") throw new LaterError(got.message);
        if (got?.t !== "machine") continue;
        ({ name, account = o.account } = got);
        try {
          return await openProject(got.socket, need.project);
        } catch (e) {
          const closing = !on && e instanceof RunnerError && e.code === "closing";
          if (!closing && (!(e instanceof LinkLostError) || tries > 20)) throw e;
          if (closing && performance.now() - start > 2 * times().closed)
            throw new Error(
              "The machine doesn't accept commands any more, but it hasn't been deleted. Try heatpipe down.",
            );
          await Bun.sleep(100);
        }
      }
    },
    async sending(id) {
      run = id;
      await told();
    },
    async again() {
      for (;;) {
        const got = await ask({ t: "again", machine: name, ...need });
        if (got?.t === "gone" || got?.t === "refused") throw new GoneError(got.message);
        if (got?.t === "machine") {
          await told(); // (a new daemon has to know it too)
          try {
            return await openLink(got.socket);
          } catch (e) {
            if (!(e instanceof LinkLostError)) throw e;
          }
        }
        await Bun.sleep(50);
      }
    },
    async ended(id, code, used = {}) {
      run = "";
      const { cpuMs, ram } = used;
      await talk?.wire.send({ t: "ended", id, code, cpuMs, ram });
    },
    close() {
      closed = true;
      talk?.wire.close();
    },
  };
}
