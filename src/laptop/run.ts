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
export type Returned = { path: string; kind: "file" | "link" | "missing"; mode: number; bytes: Uint8Array };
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
      const { tree, commit, head, branch, mergeBase, isRepo, ignoreText, root } = s;
      const { bytes, shallow } = packs[i]!;
      return {
        tree,
        commit,
        head,
        branch,
        mergeBase,
        isRepo,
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
    if (io.stdin) void passStdin(c, io.stdin, () => ended);
    else c.send({ t: "stdinEnd" });

    let started = { at: sent, apply: 0, verify: 0 };
    let parts: Uint8Array[] = [];
    for await (const { msg, body } of c.messages()) {
      if (msg.t === "out") await io.out(msg.stream, body);
      else if (msg.t === "log") io.log(msg.line);
      else if (msg.t === "started") started = { at: performance.now(), ...msg.ms };
      else if (msg.t === "file") {
        parts.push(body);
        if (msg.more) continue;
        await io.file({ path: msg.path, kind: msg.kind, mode: msg.mode, bytes: Buffer.concat(parts) });
        parts = [];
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

async function passStdin(c: Connection, from: ReadableStream<Uint8Array>, ended: () => boolean): Promise<void> {
  for await (const chunk of from) {
    if (ended()) return;
    c.send({ t: "stdin" }, chunk);
  }
  if (!ended()) c.send({ t: "stdinEnd" });
}
