import { rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { encode, type ToLaptop, type ToMachine, type Use } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";
import { type Link, openLink } from "./link.ts";
import { socketDir } from "./places.ts";
import { installRunner, openTunnel, type SshTarget, type Tunnel } from "./tunnel.ts";
import { ownRunner, speaks } from "./version.ts";

type Here = Omit<Extract<ToMachine, { t: "here" }>, "t">;
export type Contact = {
  readonly name: string;
  /** Where commands connect. It is there for as long as the contact is, also while the machine can't be reached. */
  readonly socket: string;
  readonly isUp: boolean;
  /** It has been up before. */
  readonly wasUp: boolean;
  /** Why it isn't, once a try has failed, and how many have, one after the other. */
  readonly failure: Error | null;
  readonly failures: number;
  /** For how long it hasn't been, in ms, not counting the time the laptop slept. */
  readonly silentFor: number;
  /** What the runner said last. */
  readonly use: Use | null;
  /** How long ago that was, in ms. */
  readonly useAge: number;
  /** Resolves once the machine answers. With `firstTry` it fails when the next try does, with the reason. */
  up(o?: { firstTry?: boolean }): Promise<void>;
  /** The same, and its runner says what this heatpipe does. One of another version is replaced as soon as it has nothing to do.
   * Only a command that needs it asks for that, or two laptops of different versions would replace each other's for ever. */
  ready(say: (line: string) => void, o?: { firstTry?: boolean }): Promise<void>;
  /** A command waits, for this many ms: until then it is tried every two seconds at least, however often that has failed. */
  hurry(ms: number): void;
  /** Asks now. Null without an answer. */
  ask(): Promise<Use | null>;
  /** Stops a run and forgets it. True once the machine says that it has no such run. */
  cancel(id: string): Promise<boolean>;
  close(): Promise<boolean>;
  reopen(): Promise<void>;
  /** Clears away what runs left. */
  prepareSave(): Promise<void>;
  /** What is ready for this project's next command is out of date: the machine has something new for it. */
  renew(project: string): void;
  /** Has Ubuntu updated; `use` says "building" until it is done. */
  update(): Promise<void>;
  /** Has the machine switch itself off. Resolves when it does, or after 5 seconds. */
  off(): Promise<void>;
  stop(): void;
};

/** Nobody keeps in touch with this machine any more. */
export class StoppedError extends Error {
  constructor() {
    super("heatpipe's daemon is ending. Try again.");
  }
}

/** To daemon.log. */
const note = (name: string, what: string) => console.error(`${new Date().toISOString()} ${name}: ${what}`);
const CLOSE = { t: "close" } as const;
const WAITS = [200, 500, 1000, 2000, 5000];
/** For a machine of somebody's own, which can be off all night: a command that needs it has it tried at once. */
const LONG_WAITS = [...WAITS, 15_000, 30_000];
const SHORT_TRIES = 3;
/** Connections kept ready, for the projects used last. */
const READY = 4;
const isBusy = (u: Use) => u.inUse || u.building;
/** One that a command can use as it is, and that is replaced when no command is on its way to it either. */
const fits = (u: Use) => u.speaks === speaks();

/** Keeps in touch with a machine: one SSH connection, made again whenever it breaks, and over it a word every few seconds. All
 * commands' connections go through it, and one for each project's next command is opened beforehand. */
export function contact(
  /** Or how to find out, asked before each try. `failed`: the last one didn't get there. `patience`: for how many seconds this one may try.
   * `byRecord`: nobody has looked, so it may be out of date. */
  to: SshTarget | ((o: { failed: boolean; patience: number }) => Promise<{ to: SshTarget; byRecord: boolean }>),
  o: { name: string; here(): Here },
): Contact {
  const short = Bun.hash(o.name).toString(36).slice(0, 8); // (a socket's path has to be short)
  const inner = path.join(socketDir(), `m-${short}`);
  const socket = path.join(socketDir(), `r-${short}`);
  let tunnel = null as Tunnel | null;
  let control = null as Link | null;
  let use = null as Use | null;
  let usedAt = performance.now();
  let up = false;
  let everUp = false;
  /** The try that is going on, or was the last, went by the record. */
  let byRecord = false;
  let outdated = false;
  let wantsOwn = false;
  let stopped = false;
  let downSince: number | null = performance.now();
  let failure: Error | null = null;
  let failures = 0;
  let wanted = Promise.withResolvers<void>();
  let hurryUntil = 0;
  let changed = Promise.withResolvers<void>();
  const change = () => {
    changed.resolve();
    changed = Promise.withResolvers();
  };

  // One question at a time on the control connection, since the answers don't say what they are to.
  let turn: Promise<unknown> = Promise.resolve();
  function request<T extends ToLaptop["t"]>(
    l: Link,
    msg: ToMachine,
    kind: T,
    patience = 8000,
  ): Promise<Extract<ToLaptop, { t: T }>> {
    const answer = turn.then(async () => {
      if (!(await l.wire.send(msg))) throw new Error("the connection is gone");
      const late = Bun.sleep(patience).then(() => {
        throw new Error("the runner doesn't answer");
      });
      const next = await Promise.race([l.frames.next(), late]);
      if (next.done) throw new Error("the connection is gone");
      const got = next.value.msg;
      if (got.t === "error") throw new Error(got.message);
      if (got.t !== kind) throw new Error(`expected ${kind}, but got ${got.t}`);
      return got as Extract<ToLaptop, { t: T }>;
    });
    turn = answer.catch(() => {});
    return answer;
  }
  const isFree = () => wantsOwn && !isBusy(use!) && !(fits(use!) && o.here().busy);
  const sayHere = async (l: Link): Promise<Use> => {
    use = (await request(l, { t: "here", ...o.here() }, "use")).use;
    usedAt = performance.now();
    return use;
  };

  /** Connects to the runner. Puts one there if there is none, or if another version's is in the way and has nothing to do. */
  async function connect(): Promise<Link> {
    const { version } = await ownRunner();
    // Short tries right after a break: one that began while the network was away hangs, also when it is back.
    const patience = typeof to === "function" && everUp && failures <= SHORT_TRIES ? 3 : 8;
    byRecord = false;
    const found = typeof to === "function" ? await to({ failed: failures > 0, patience }) : { to, byRecord: false };
    const at = found.to;
    ({ byRecord } = found);
    if (stopped) throw new StoppedError();
    tunnel = await openTunnel(at, inner, patience);
    const greet = async (): Promise<Link | null> => {
      const l = await openLink(inner).catch(() => null);
      if (!l) return null;
      return sayHere(l).then(
        () => l,
        () => {
          l.close();
          return null;
        },
      );
    };
    let l = (await greet()) as Link | null;
    if (!l && byRecord) throw new Error("nobody answers where heatpipe was"); // (so the next try looks first)
    // Closed first: another laptop's run may be on its way to it.
    const replace = l !== null && use!.version !== version && isFree() && (await request(l, CLOSE, "closed")).ok;
    if (!l || replace) {
      l?.close();
      // One that doesn't answer may only be starting, by another laptop's doing: that is none of ours to replace.
      await installRunner(at, { onlyIfNone: !replace });
      l = null;
      for (let i = 0; i < 40 && !l; i++) {
        l = await greet();
        if (!l) await Bun.sleep(50);
      }
    }
    if (l) {
      outdated = use!.version !== version;
      return l;
    }
    throw new Error("the machine's runner was started, but doesn't answer");
  }

  void (async () => {
    while (!stopped) {
      try {
        control = await connect();
        up = true;
        everUp = true;
        downSince = null;
        failure = null;
        failures = 0;
        note(o.name, outdated ? "connected, with a runner of another version" : "connected");
        change();
        const l = control;
        // In step with the clock; a question that fails means that the connection is gone.
        for (;;) {
          const over = await Promise.race([
            tunnel!.closed.then(() => true),
            l.wire.closed.then(() => true),
            Bun.sleep(outdated ? Math.min(500, times().here) : times().here).then(() => false),
          ]);
          if (over || stopped) break;
          await sayHere(l);
          change();
          if (outdated && isFree()) break; // (now it can be replaced)
        }
      } catch (e) {
        failure = e as Error;
        note(o.name, failure.message);
      }
      if (up) downSince = performance.now();
      const wasUp = up;
      if (wasUp) note(o.name, "disconnected");
      up = false;
      control?.close();
      control = null;
      tunnel?.close();
      dropReady();
      failures++;
      change();
      const waits = typeof to === "function" ? LONG_WAITS : WAITS;
      const usual = wasUp ? 50 : waits[Math.min(failures, waits.length) - 1]!;
      const wait = performance.now() < hurryUntil ? Math.min(usual, 2000) : usual;
      if (!stopped) await Promise.race([Bun.sleep(wait), wanted.promise]);
      wanted = Promise.withResolvers();
    }
  })();

  // Connections opened beforehand: to open one takes two or three trips to the machine, which the next command is spared.
  type Ready = { far: net.Socket; hello: Buffer };
  const ready = new Map<string, Ready>();
  function dropReady(key?: string): void {
    for (const [k, r] of ready)
      if (key === undefined || k === key) {
        ready.delete(k);
        r.far.destroy();
      }
  }
  async function prepare(project: { key: string; name: string }): Promise<void> {
    if (!up || outdated) return dropReady(project.key);
    const far = net.connect({ path: inner });
    far.on("error", () => {});
    far.write(encode({ t: "open", project }));
    const first = await firstFrame(far);
    if (first?.msg.t !== "hello") return void far.destroy();
    if (ready.has(project.key)) dropReady(project.key);
    ready.set(project.key, { far, hello: first.bytes });
    far.once("close", () => ready.get(project.key)?.far === far && ready.delete(project.key));
    for (const old of [...ready.keys()].slice(0, -READY)) dropReady(old);
  }

  async function relay(near: net.Socket): Promise<void> {
    near.on("error", () => {});
    const first = await firstFrame(near);
    if (!first) return void near.destroy();
    const project = first.msg.t === "open" ? (first.msg as Extract<ToMachine, { t: "open" }>).project : null;
    const waiting = project && ready.get(project.key);
    let far: net.Socket;
    if (waiting) {
      ready.delete(project.key);
      far = waiting.far;
      void prepare(project); // (the next one may come before this one is done)
      near.write(waiting.hello);
      far.write(first.bytes.subarray(first.size));
    } else {
      far = net.connect({ path: inner });
      far.on("error", () => {});
      far.write(first.bytes);
    }
    near.pipe(far);
    far.pipe(near);
    far.once("close", () => near.destroySoon());
    near.once("close", () => {
      far.destroySoon();
      if (project) void prepare(project);
    });
    if (near.destroyed) far.destroySoon();
  }
  rmSync(socket, { force: true });
  const server = net.createServer({ pauseOnConnect: true }, (near) => void relay(near));
  const mask = process.umask(0o177);
  server.listen(socket);
  process.umask(mask);

  const self: Contact = {
    name: o.name,
    socket,
    get isUp() {
      return up;
    },
    get wasUp() {
      return everUp;
    },
    get failure() {
      return failure;
    },
    get failures() {
      return failures;
    },
    get silentFor() {
      return downSince === null ? 0 : performance.now() - downSince;
    },
    get use() {
      return use;
    },
    get useAge() {
      return performance.now() - usedAt;
    },
    async up(how = {}) {
      const before = failures;
      if (!up && typeof to === "function") wanted.resolve();
      while (!up) {
        if (stopped) throw new StoppedError();
        if (how.firstTry && failures > before && failure && !byRecord) throw failure;
        await changed.promise;
      }
    },
    async ready(say, how) {
      let told = false;
      for (;;) {
        await self.up(how);
        wantsOwn = outdated;
        if (!outdated || fits(use!)) return;
        if (!told && isBusy(use!)) {
          told = true;
          say("the machine has a run of another version of heatpipe. This waits for it to end, then replaces it.");
        }
        await changed.promise;
      }
    },
    hurry(ms) {
      hurryUntil = performance.now() + ms;
    },
    ask: async () => (control ? sayHere(control).catch(() => null) : null),
    // (that it was sent says little: the connection may be dead, and nobody has noticed)
    async cancel(id) {
      const l = control;
      if (!l || !(await l.wire.send({ t: "cancel", id }))) return false;
      return sayHere(l).then(
        (now) => !now.runs.some((r) => r.id === id),
        () => false,
      );
    },
    close: async () => (control ? (await request(control, { t: "close" }, "closed")).ok : false),
    async prepareSave() {
      if (!control) throw new Error("the machine can't be reached");
      await request(control, { t: "prepareSave" }, "ready", 120_000);
    },
    renew: (project) => dropReady(project),
    update: async () => void (await control?.wire.send({ t: "update" })),
    reopen: async () => void (await control?.wire.send({ t: "reopen" })),
    // Waits until the machine is going, which ends the connection. One closed right after the word would take the word with it.
    async off() {
      const l = control;
      if (!l || !(await l.wire.send({ t: "off" }))) return;
      await Promise.race([l.wire.closed, Bun.sleep(5000)]);
    },
    stop() {
      stopped = true;
      dropReady();
      control?.close();
      tunnel?.close();
      server.close();
      rmSync(socket, { force: true });
      change();
    },
  };
  return self;
}

/** The first message on a connection, with all bytes that have come so far; `size` of them are the message's. The socket is
 * paused afterwards, and nothing of it is lost. */
function firstFrame(s: net.Socket): Promise<{ msg: { t: string }; bytes: Buffer; size: number } | null> {
  return new Promise((done) => {
    let all: Buffer = Buffer.alloc(0);
    const end = (got: { msg: { t: string }; bytes: Buffer; size: number } | null) => {
      s.off("data", take);
      s.off("close", gone);
      s.pause();
      done(got);
    };
    const gone = () => end(null);
    const take = (chunk: Buffer) => {
      all = Buffer.concat([all, chunk]);
      if (all.length < 8) return;
      const header = all.readUInt32BE(0);
      const size = 8 + header + all.readUInt32BE(4);
      if (header > 4_000_000 || size > 80_000_000) return end(null); // (that is none of ours)
      if (all.length >= size) end({ msg: JSON.parse(all.toString("utf8", 8, 8 + header)), bytes: all, size });
    };
    s.on("data", take);
    s.on("close", gone);
    s.resume();
  });
}
