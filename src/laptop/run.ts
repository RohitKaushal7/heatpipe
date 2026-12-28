import type { BaseSpec, RunRequest, SentFolder } from "../shared/protocol.ts";
import type { Link, ProjectLink } from "./link.ts";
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
  spec: BaseSpec | null;
  depsKey: string | null;
  /** The longest it may take. */
  maxMs: number;
  maxBytes?: number;
};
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
  stdin: ReadableStream<Uint8Array> | null;
};
export type Timing = { pack: number; packBytes: number; apply: number; verify: number; command: number; wait: number };
export type Ended = { code: number; signal: string | null; ms: Timing };

/** What a machine that holds `have` needs for this run. */
export async function packRun(r: RunOn, have: Have): Promise<{ req: RunRequest; body: Uint8Array }> {
  const all = [r.snapshot, ...r.withs];
  const packs = await Promise.all(all.map((s) => makePack(s, have, { maxBytes: r.maxBytes })));
  const folders = all.map((s, i): SentFolder => {
    const { tree, commit, head, branch, mergeBase, isRepo, mainName, ignoreText, root } = s;
    const { bytes, shallow } = packs[i]!;
    const packBytes = bytes.length;
    return {
      ...{ tree, commit, head, branch, mergeBase, isRepo, mainName, ignoreText },
      ...{ laptopPath: root, shallow, packBytes },
    };
  });
  const { argv, env, cpus, out, spec, depsKey, maxMs } = r;
  const req = {
    folder: folders[0]!,
    withs: folders.slice(1),
    cwd: r.snapshot.cwd,
    ...{ argv, env, cpus, out, spec, depsKey, maxMs },
  };
  return { req, body: Buffer.concat(packs.map((p) => p.bytes)) };
}

const newId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(3))).toString("hex");
/** The laptop confirms what it has this often, and at the end. */
const CONFIRM = 4_000_000;

/** Sends the folders and the command, passes on what comes back, then fetches the results. */
export function runOn(
  dial: () => Promise<ProjectLink>,
  r: RunOn,
  io: RunIo,
): { id: string; done: Promise<Ended>; signal(n: "SIGINT" | "SIGTERM"): void } {
  const id = newId();
  let ended = false;
  let link: ProjectLink | null = null;
  const waiting: ("SIGINT" | "SIGTERM")[] = []; // (signals from before there was a link)
  const done = (async () => {
    const start = performance.now();
    link = await dial();
    const { wire, frames } = link;
    const { req, body } = await packRun(r, link.hello.have);
    await wire.send({ t: "run", id, req }, body);
    const sent = performance.now();
    for (const name of waiting.splice(0)) await wire.send({ t: "signal", name });
    let taken: (total: number) => void = () => {};
    if (io.stdin) taken = passStdin(link, io.stdin, () => ended);
    else await wire.send({ t: "stdinEnd" });

    let started = { at: sent, apply: 0, verify: 0 };
    let at = 0;
    let confirmed = 0;
    for await (const { msg, body, bytes } of frames) {
      if (msg.t === "stdinOk") {
        taken(msg.taken);
        continue;
      }
      if (msg.t === "out") await io.out(msg.stream, body);
      else if (msg.t === "log") io.log(msg.line);
      else if (msg.t === "started") started = { at: performance.now(), ...msg.ms };
      else if (msg.t === "error") {
        await wire.send({ t: "done" });
        throw new Error(msg.message);
      } else if (msg.t === "exit") {
        ended = true;
        await fetchResults(link, r.out, io);
        await wire.send({ t: "done" });
        const { apply, verify } = started;
        const pack = sent - start;
        const packBytes = body.length;
        const ms = { pack, packBytes, apply, verify, command: msg.ms, wait: started.at - sent };
        return { code: msg.code, signal: msg.signal, ms };
      }
      at += bytes;
      if (at - confirmed >= CONFIRM) {
        confirmed = at;
        await wire.send({ t: "got", to: at });
      }
    }
    throw new Error("the machine went away before the command ended");
  })().finally(() => {
    ended = true;
  });
  return {
    id,
    done,
    signal(name) {
      if (ended) return;
      if (link) void link.wire.send({ t: "signal", name });
      else waiting.push(name);
    },
  };
}

async function fetchResults(link: Link, out: string[], io: RunIo): Promise<void> {
  if (out.length === 0) return;
  await link.wire.send({ t: "fetch", skip: [] });
  for await (const { msg, body } of link.frames) {
    if (msg.t === "sent") return;
    if (msg.t === "error") throw new Error(msg.message);
    if (msg.t === "file")
      await io.file({ path: msg.path, kind: msg.kind, mode: msg.mode, bytes: body, more: msg.more });
  }
  throw new Error("the machine went away before the results were back");
}

/** How far stdin may run ahead of the command, so that a command that doesn't read can't fill the memory on either side. */
const AHEAD = 4_000_000;
const PIECE = 256 * 1024;

/** Passes stdin on. The answer is told whenever the machine says how much the command has taken so far. */
function passStdin(link: Link, from: ReadableStream<Uint8Array>, ended: () => boolean): (total: number) => void {
  let passed = 0;
  let took = 0;
  let wake: () => void = () => {};
  void (async () => {
    for await (const chunk of from) {
      for (let at = 0; at < chunk.length; at += PIECE) {
        while (passed - took >= AHEAD)
          await new Promise<void>((go) => {
            wake = go;
          });
        if (ended()) return;
        const piece = chunk.subarray(at, at + PIECE);
        passed += piece.length;
        await link.wire.send({ t: "stdin" }, piece);
      }
    }
    if (!ended()) await link.wire.send({ t: "stdinEnd" });
  })();
  return (total) => {
    took = total;
    wake();
  };
}
