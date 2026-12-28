import type { BaseSpec, SentFolder } from "../shared/protocol.ts";
import type { Connection } from "./connect.ts";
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

/** Sends the folders and the command in one go, then passes on what comes back. */
export function runOn(
  c: Connection,
  r: RunOn,
  io: RunIo,
): { done: Promise<{ code: number; signal: string | null; ms: Timing }>; signal(n: "SIGINT" | "SIGTERM"): void } {
  let ended = false;
  const done = (async () => {
    const start = performance.now();
    const have = c.hello.have;
    const packs = await Promise.all([r.snapshot, ...r.withs].map((s) => makePack(s, have, { maxBytes: r.maxBytes })));
    const folders = [r.snapshot, ...r.withs].map((s, i): SentFolder => {
      const { tree, commit, head, branch, mergeBase, isRepo, mainName, ignoreText, root } = s;
      const { bytes, shallow } = packs[i]!;
      return {
        tree,
        commit,
        head,
        branch,
        mergeBase,
        isRepo,
        mainName,
        ignoreText,
        laptopPath: root,
        shallow,
        packBytes: bytes.length,
      };
    });
    const { argv, env, cpus, out, spec, depsKey } = r;
    const req = {
      folder: folders[0]!,
      withs: folders.slice(1),
      cwd: r.snapshot.cwd,
      argv,
      env,
      cpus,
      out,
      spec,
      depsKey,
    };
    const body = Buffer.concat(packs.map((p) => p.bytes));
    c.send({ t: "run", req }, body);
    const sent = performance.now();
    let taken: (bytes: number) => void = () => {};
    if (io.stdin) taken = passStdin(c, io.stdin, () => ended);
    else c.send({ t: "stdinEnd" });

    let started = { at: sent, apply: 0, verify: 0 };
    for await (const { msg, body } of c.messages()) {
      if (msg.t === "out") await io.out(msg.stream, body);
      else if (msg.t === "log") io.log(msg.line);
      else if (msg.t === "started") started = { at: performance.now(), ...msg.ms };
      else if (msg.t === "stdinOk") taken(msg.bytes);
      else if (msg.t === "file") {
        await io.file({ path: msg.path, kind: msg.kind, mode: msg.mode, bytes: body, more: msg.more });
      } else if (msg.t === "error") throw new Error(msg.message);
      else if (msg.t === "exit") {
        const { apply, verify } = started;
        const ms = {
          pack: sent - start,
          packBytes: body.length,
          apply,
          verify,
          command: msg.ms,
          wait: started.at - sent,
        };
        return {
          code: msg.code,
          signal: msg.signal,
          ms: { ...ms, packBytes: folders.reduce((n, f) => n + f.packBytes, 0) },
        };
      }
    }
    throw new Error("the machine went away before the command ended");
  })().finally(() => {
    ended = true;
  });
  return { done, signal: (name) => void (ended || c.send({ t: "signal", name })) };
}

/** How far stdin may run ahead of the command, so that a command that doesn't read can't fill the memory on either side. */
const AHEAD = 4_000_000;
const PIECE = 256 * 1024;

/** Passes stdin on. The answer is told whenever the machine says how much the command has taken. */
function passStdin(c: Connection, from: ReadableStream<Uint8Array>, ended: () => boolean): (bytes: number) => void {
  let ahead = 0;
  let wake: () => void = () => {};
  void (async () => {
    for await (const chunk of from) {
      for (let at = 0; at < chunk.length; at += PIECE) {
        while (ahead >= AHEAD)
          await new Promise<void>((go) => {
            wake = go;
          });
        if (ended()) return;
        const piece = chunk.subarray(at, at + PIECE);
        ahead += piece.length;
        c.send({ t: "stdin" }, piece);
      }
    }
    if (!ended()) c.send({ t: "stdinEnd" });
  })();
  return (bytes) => {
    ahead -= bytes;
    wake();
  };
}
