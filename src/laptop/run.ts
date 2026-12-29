import type {
  BaseSpec,
  Changes,
  RunRequest,
  SentFolder,
  Setup,
  Size,
  ToLaptop,
  ToMachine,
  ToolVersions,
} from "../shared/protocol.ts";
import { type Link, LinkLostError, type ProjectLink, RunnerError } from "./link.ts";
import type { Have } from "./pack.ts";
import { makePack } from "./pack.ts";
import type { Snapshot } from "./snapshot.ts";

export type RunOn = {
  snapshot: Snapshot;
  withs: Snapshot[];
  argv: string[];
  env: Record<string, string>;
  cpus?: number;
  /** Absolute laptop paths. */
  out: string[];
  /** Folders that are here, whether git knows of them or not. */
  folders?: string[];
  spec: BaseSpec | null;
  depsKey: string | null;
  tools?: ToolVersions;
  setup?: Setup | null;
  /** The longest it may take. */
  maxMs: number;
  maxBytes?: number;
  /** The most that may be sent of files that git ignores and that were asked for, and of each folder that goes along. */
  maxAlso?: number;
  tty?: Size | null;
  keep?: boolean;
  /** Bring back what it made or changed as well. */
  changes?: RunRequest["changes"];
};
/** A command in the folder that a failed run left on the machine. */
export type LookInto = { into: string; argv: string[]; env: Record<string, string>; tty: Size | null; maxMs: number };
/** Something that comes back, or a piece of it: a large file arrives in several, the last without `more`. */
export type Returned = {
  path: string;
  kind: "file" | "link" | "missing";
  mode: number;
  bytes: Uint8Array;
  more?: boolean;
};
export type RunIo = {
  out(stream: 1 | 2, bytes: Uint8Array): void | Promise<void>;
  log(line: string): void;
  file(f: Returned): void | Promise<void>;
  /** What of its changes doesn't come back. */
  changes?(c: Changes): void | Promise<void>;
  stdin: ReadableStream<Uint8Array> | null;
  /** The command is about to start there. */
  started?(): void;
  /** The connection broke; the run goes on. */
  lost(): void;
  back(): void;
};
/** How to reach the machine. `again` is asked after every loss, with when it began (as performance.now() counts, which stands
 * still while the laptop sleeps). It takes as long as it takes, and gives up with a GoneError. */
export type Dial = {
  first(): Promise<ProjectLink>;
  again(since: number): Promise<Link>;
  /** Told a run's name before it is sent. */
  sending?(id: string): Promise<void>;
};

/** The machine, or what it knew of the run, is no more. */
export class GoneError extends Error {
  constructor(
    message = "Your laptop was away for more than an hour, so the machine and the result are gone. Run the command again.",
  ) {
    super(message);
  }
}
export type Timing = { pack: number; packBytes: number; apply: number; verify: number; command: number; wait: number };
export type Ended = { code: number; signal: string | null; ms: Timing; cpuMs?: number; ram?: number };

/** What a machine that holds `have` needs for this run. */
export async function packRun(r: RunOn, have: Have): Promise<{ req: RunRequest; body: Uint8Array }> {
  const all = [r.snapshot, ...r.withs];
  const packs = await Promise.all(
    all.map((s, i) => {
      const maxBytes = i > 0 && r.maxAlso !== undefined ? r.maxAlso : r.maxBytes;
      return makePack(s, have, { maxBytes, maxAlso: r.maxAlso });
    }),
  );
  const folders = all.map((s, i): SentFolder => {
    const { tree, commit, head, branch, mergeBase, isRepo, mainName, ignoreText, root } = s;
    const { bytes, shallow, whole } = packs[i]!;
    const packBytes = bytes.length;
    return {
      ...{ tree, commit, head, branch, mergeBase, isRepo, mainName, ignoreText },
      ...{ laptopPath: root, shallow, whole, packBytes },
    };
  });
  const { argv, env, cpus, out, folders: known = [], spec, depsKey, tools = {}, setup = null, maxMs } = r;
  const { tty = null, keep = false, changes } = r;
  const req = {
    folder: folders[0]!,
    withs: folders.slice(1),
    cwd: r.snapshot.cwd,
    ...{ argv, env, cpus, out, known, spec, depsKey, tools, setup, maxMs, tty, keep, changes },
  };
  return { req, body: Buffer.concat(packs.map((p) => p.bytes)) };
}

const newId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(3))).toString("hex");
/** The laptop confirms what it has this often. */
const CONFIRM = 4_000_000;

/** Sends the folders and the command, passes on what comes back, then fetches the results. It all happens once, over as many
 * connections as it takes. */
export function runOn(
  dial: Dial,
  r: RunOn | LookInto,
  io: RunIo,
): { id: string; done: Promise<Ended>; signal(n: "SIGINT" | "SIGTERM"): void; resize(size: Size): void } {
  const id = newId();
  const input = new Input(io.stdin);
  let link: Link | null = null;
  let ended = false;
  const signals: ("SIGINT" | "SIGTERM")[] = []; // (given while there was no connection)

  // What the machine has of us, and we of it.
  let runner = "";
  let request: { msg: ToMachine; body: Uint8Array } | null = null; // until it is known to have arrived
  let size: Size | null = null; // the terminal's, once it has changed
  const fetches = "out" in r && (r.out.length > 0 || r.changes !== undefined);
  let packBytes = 0;
  let at = 0;
  let confirmed = 0;
  let exit: Extract<ToLaptop, { t: "exit" }> | null = null;
  let stopped: RunnerError | null = null; // by the machine, because its time was up
  const files = new Set<string>();
  let part: { path: string; at: number } | undefined;

  const start = performance.now();
  let sent = 0;
  let started = { at: 0, apply: 0, verify: 0 };

  const tell = async (l: Link, msg: ToMachine, body?: Uint8Array) => {
    if (!(await l.wire.send(msg, body))) throw new LinkLostError("the connection broke");
  };
  const hear = async (l: Link) => {
    const next = await l.frames.next();
    if (next.done) throw new LinkLostError("the connection broke");
    return next.value;
  };
  const sendRun = async (l: Link) => {
    await tell(l, request!.msg, request!.body);
    sent ||= performance.now();
    started.at ||= sent;
  };

  /** Finds the run again on a new connection. */
  const attach = async (l: Link): Promise<number> => {
    await tell(l, { t: "attach", id, from: at });
    const { msg } = await hear(l);
    if (msg.t === "attached") return msg.stdin;
    if (msg.t !== "unknown") throw new Error(msg.t === "error" ? msg.message : `expected the run, but got ${msg.t}`);
    // The same runner has never heard of it: then it never arrived, and nothing of it has run.
    if (!request || msg.runner !== runner)
      throw new GoneError(
        "heatpipe's service on the machine was restarted, and your run was lost. Run the command again.",
      );
    if (!project) throw new GoneError();
    await tell(l, { t: "open", project });
    const hello = (await hear(l)).msg;
    if (hello.t !== "hello") throw new Error(hello.t === "error" ? hello.message : `expected a hello, got ${hello.t}`);
    await sendRun(l);
    return 0;
  };
  let project: { key: string; name: string } | null = null;

  /** From wherever things are to the end. */
  const talk = async (l: Link): Promise<Ended> => {
    while (!exit && !stopped) {
      const { msg, body, bytes } = await hear(l);
      if (msg.t === "stdinOk") {
        input.taken(msg.taken);
        continue;
      }
      request = null; // (it speaks of the run, so it has it)
      if (msg.t === "out") await io.out(msg.stream, body);
      else if (msg.t === "log") io.log(msg.line);
      else if (msg.t === "started") {
        started = { at: performance.now(), ...msg.ms };
        io.started?.();
      } else if (msg.t === "error") {
        const error = new RunnerError(msg.message, msg.code, msg.ran);
        if (msg.code === "closing") throw error;
        if (!msg.ran) {
          await l.wire.send({ t: "done" });
          throw error;
        }
        stopped = error; // (what it has made until then comes back all the same)
      } else if (msg.t === "exit") exit = msg;
      at += bytes;
      if (at - confirmed >= CONFIRM) {
        confirmed = at;
        await tell(l, { t: "got", to: at });
      }
    }
    ended = true;
    if (fetches) {
      await tell(l, { t: "fetch", skip: [...files], part });
      for (;;) {
        const { msg, body } = await hear(l);
        if (msg.t === "sent") break;
        if (msg.t === "error") throw new Error(msg.message);
        if (msg.t === "changes") await io.changes?.(msg.changes);
        if (msg.t !== "file") continue;
        await io.file({ path: msg.path, kind: msg.kind, mode: msg.mode, bytes: body, more: msg.more });
        if (msg.more) part = { path: msg.path, at: (part?.path === msg.path ? part.at : 0) + body.length };
        else {
          files.add(msg.path);
          part = undefined;
        }
      }
    }
    await l.wire.send({ t: "done" });
    if (!exit) throw stopped;
    const { apply, verify } = started;
    const ms = { pack: sent - start, packBytes, apply, verify, command: exit.ms, wait: started.at - sent };
    const { code, signal, cpuMs, ram } = exit;
    return { code, signal, ms, cpuMs, ram };
  };

  const overOneMachine = async (first: ProjectLink): Promise<Ended> => {
    ({ runner } = first.hello);
    project = first.project;
    if ("into" in r) request = { msg: { t: "look", id, ...r }, body: new Uint8Array() };
    else {
      const { req, body } = await packRun(r, first.hello.have);
      request = { msg: { t: "run", id, req }, body };
    }
    packBytes = request.body.length;
    let l: Link = first;
    let since = 0;
    for (let again = false; ; again = true) {
      try {
        let stdin = 0;
        if (again) {
          l = await dial.again(since);
          stdin = await attach(l);
        } else {
          await dial.sending?.(id);
          await sendRun(l);
        }
        link = l;
        if (again) io.back();
        input.goOn(l, stdin);
        for (const name of signals.splice(0)) await tell(l, { t: "signal", name });
        if (size) await tell(l, { t: "resize", ...size });
        return await talk(l);
      } catch (e) {
        if (!(e instanceof LinkLostError)) throw e;
        const known = link !== null || !again;
        link = null;
        input.pause();
        l.close();
        if (!known) continue;
        since = performance.now();
        io.lost();
      }
    }
  };
  const done = (async () => {
    for (;;) {
      try {
        return await overOneMachine(await dial.first());
      } catch (e) {
        // The machine was about to go when the run reached it, and has taken nothing: the next one gets it.
        if (!(e instanceof RunnerError && e.code === "closing")) throw e;
        link = null;
        input.pause();
      }
    }
  })().finally(() => {
    ended = true;
    input.stop();
  });
  return {
    id,
    done,
    signal(name) {
      if (ended) return;
      if (link) void link.wire.send({ t: "signal", name });
      else signals.push(name);
    },
    resize(to) {
      size = to;
      if (link && !ended) void link.wire.send({ t: "resize", ...to });
    },
  };
}

/** How far stdin may run ahead of the command, so that a command that doesn't read can't fill the memory on either side. */
const AHEAD = 4_000_000;
const PIECE = 256 * 1024;

/** Passes stdin on, in order and once, whatever happens to the connections. It keeps what the command hasn't taken yet: at most
 * 4 MB, which a new connection may need again. */
class Input {
  #kept: Uint8Array[] = [];
  /** Where the kept part begins and ends, counted from the start of stdin. */
  #from = 0;
  #to = 0;
  #ended = false;
  #link: Link | null = null;
  #change = Promise.withResolvers<void>();
  #stopped = false;

  constructor(source: ReadableStream<Uint8Array> | null) {
    if (source) void this.#read(source);
    else this.#ended = true;
  }
  #changed(): void {
    this.#change.resolve();
    this.#change = Promise.withResolvers();
  }
  async #read(source: ReadableStream<Uint8Array>): Promise<void> {
    for await (const chunk of source)
      for (let at = 0; at < chunk.length; at += PIECE) {
        while (this.#to - this.#from >= AHEAD && !this.#stopped) await this.#change.promise;
        if (this.#stopped) return;
        const piece = chunk.slice(at, at + PIECE);
        this.#kept.push(piece);
        this.#to += piece.length;
        this.#changed();
      }
    this.#ended = true;
    this.#changed();
  }

  /** From byte `at` on, over this connection. */
  goOn(link: Link, at: number): void {
    this.#link = link;
    void (async () => {
      const mine = () => this.#link === link && !this.#stopped;
      for (let next = at; mine(); ) {
        if (next < this.#to) {
          let start = this.#from;
          const piece = this.#kept.find((k) => {
            const has = next < start + k.length;
            if (!has) start += k.length;
            return has;
          })!;
          const rest = piece.subarray(next - start);
          next += rest.length;
          if (!(await link.wire.send({ t: "stdin" }, rest))) return;
        } else if (this.#ended) {
          await link.wire.send({ t: "stdinEnd" });
          return;
        } else await this.#change.promise;
      }
    })();
  }
  pause(): void {
    this.#link = null;
    this.#changed();
  }
  /** The command has taken this much in all. */
  taken(total: number): void {
    while (this.#kept.length > 0 && this.#from + this.#kept[0]!.length <= total)
      this.#from += this.#kept.shift()!.length;
    this.#changed();
  }
  stop(): void {
    this.#stopped = true;
    this.#changed();
  }
}
