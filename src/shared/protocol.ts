import type { Have } from "../laptop/pack.ts";
import type { Snapshot } from "../laptop/snapshot.ts";

// What the laptop and a machine's runner say to each other, over the runner's socket, which SSH forwards to the laptop. A frame
// is two lengths, a JSON header and raw bytes: [u32 header][u32 body][header][body], big-endian.
//
// A run goes like this. The laptop says `open`, gets `hello`, and sends `run` with a name it picked. What follows comes from the
// run's journal, up to `exit` or `error`, and the laptop confirms with `got` how far it has it. Then it asks for the files with
// `fetch`, gets them up to `sent`, and says `done`: only then does the machine forget the run. If the connection breaks, the
// next one says `attach` instead of `run`, and goes on from where the last one got to. A broken connection stops nothing;
// `cancel` does.

/** How a project's base is made. `packages` and `deps` are globs from its root. `kept` are folders: absolute, under ~, or from
 * the root. */
export type BaseSpec = { install?: string; warm?: string; packages: string[]; kept: string[]; deps: string[] };
/** Versions of tools, by tool. */
export type ToolVersions = Record<string, string>;
/** What a project needs of the whole machine: Ubuntu's packages, and a script that runs as root. `key` changes with them. */
export type Setup = { key: string; apt: string[]; script: string | null };
export type BaseInfo = { id: string; commit: string; tree: string; depsKey: string; bytes: number };
/** Body: a pack with the commit alone for an archive, or with everything. */
export type BaseRequest = {
  commit: string;
  tree: string;
  source: { kind: "archive"; url: string } | { kind: "pack" };
  spec: BaseSpec;
  tools: ToolVersions;
  setup: Setup | null;
  /** Nobody waits for it: whatever else runs on the machine goes first. */
  quiet?: boolean;
};

/** What a command, the daemon and a machine's runner say to each other, as one number. Versions of heatpipe with the same one work
 * together, so an update doesn't have to wait for what runs. Raised when that changes; a test says when it did. */
export const SPEAKS = 4;

/** What a machine or an image has ready. `bases`: each project's, by the project's key and the base's id. `setup`: heatpipe's own
 * part by its version, the day of Ubuntu's last updates, and each project's system packages and script, by its key. */
export type Holds = { bases: Record<string, string>; setup: Record<string, string> };

/** A folder as the laptop sees it. `packBytes` is its share of the request's body. */
export type SentFolder = Pick<Snapshot, "tree" | "commit" | "head" | "branch" | "mergeBase" | "ignoreText"> & {
  isRepo: boolean;
  /** The main branch's name, for origin/<name>. */
  mainName: string;
  /** Its path on the laptop, where the command can also find it. */
  laptopPath: string;
  /** Of its pack: where history is cut off, and where it no longer is. */
  shallow: string[];
  whole: string[];
  packBytes: number;
};
/** Of a terminal, in characters. */
export type Size = { cols: number; rows: number };
/** Body: the folder's pack, then each of `withs`'. */
export type RunRequest = {
  folder: SentFolder;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
  cpus?: number;
  /** Laptop paths to bring back afterwards, under any of the folders or /tmp. */
  out: string[];
  /** Folders that the laptop has where the command works or writes, though git may not know of them. */
  known: string[];
  /** Bring back what the command made or changed as well, though nobody named it. */
  changes?: {
    /** Files that git ignores and are wanted all the same. */
    brings: string[];
    /** With more than this in all, nothing of it comes. */
    maxBytes: number;
  };
  /** The longest it may take. */
  maxMs: number;
  /** Give it a terminal of this size, as a shell needs one. */
  tty: Size | null;
  /** If it fails, hold its folder for an hour. */
  keep: boolean;
  /** The laptop's deps key, and how to install when the base's differs. */
  depsKey: string | null;
  spec: BaseSpec | null;
  tools: ToolVersions;
  setup: Setup | null;
  withs: SentFolder[];
};

/** What of a command's changes doesn't come back, by the laptop's paths. */
export type Changes = {
  deleted: string[];
  /** `bytes`: of all that would have come, and the path is the largest of it. */
  left: { path: string; why: "ignored" | "starts something" | "secret" | "too large"; bytes?: number }[];
};

/** How busy a machine is. Cores are counted in cores: 2.5 is two and a half of them. */
export type Load = {
  /** Of each core over the last second, 0 to 1. */
  cores: number[];
  /** Bytes in use, and there are. */
  ram: number;
  ramOf: number;
  /** The last 150 s in steps of 5, the newest last: cores in use, and bytes. */
  recent: [cores: number, ram: number][];
  /** The last hour's whole minutes, the newest last. `n` counts from the machine's start, also when the runner is started again.
   * `most` and `ram` are the most there was in it. */
  minutes: { n: number; cores: number; most: number; ram: number }[];
  /** How long ago the newest of them ended, in ms. */
  minutesAgo: number;
  /** In a container on somebody's own machine: all its CPUs, the memory that can still be had there, in bytes, and how many cores are
   * in use by what isn't in the container, on average over the last half a minute. */
  whole?: { cpus: number; ramFree: number; others: number };
};
/** What one run has of it. `on`: the cores its threads are on now. `recent` is in the steps of the machine's. */
export type RunLoad = { cores: number; ram: number; recent: number[]; on: number[] };

/** closing: the machine is about to go and takes nothing new. Ask for another. */
export type ErrorCode =
  "archive" | "mismatch" | "install" | "base" | "tools" | "time" | "disk" | "closing" | "internal";
/** What a machine is doing, by its own account. The times are how long ago, so that no clock has to agree with another. */
export type Use = {
  /** Which runner this is, by its contents. */
  version: string;
  /** Its number. Older ones say none. */
  speaks?: number;
  /** A run is going, or something it left is still wanted. Then the machine stays. */
  inUse: boolean;
  /** Since the last use, in ms; 0 while in use. */
  idleFor: number;
  building: boolean;
  runs: { id: string; project: string; state: "running" | "waiting" | "kept"; for: number; load?: RunLoad }[];
  holds: Holds;
  load?: Load;
};
/** `runner` names the process that answers. One that was started again knows nothing of the runs before it. */
export type Hello = { t: "hello"; runner: string; have: Have; base: BaseInfo | null };
export type ToLaptop =
  | Hello
  | { t: "log"; line: string }
  | { t: "base"; info: BaseInfo }
  | { t: "started"; ms: { apply: number; verify: number } }
  | { t: "out"; stream: 1 | 2 }
  /** `cpuMs` and `ram`: all the CPU time it used, and the most memory it had. */
  | { t: "exit"; code: number; signal: string | null; ms: number; cpuMs?: number; ram?: number }
  /** `ran`: the command had started, so there may be something to bring back, and to hold. */
  | { t: "error"; code: ErrorCode; message: string; ran?: boolean }
  /** To `attach`: how much of stdin has arrived here. The laptop goes on from there. */
  | { t: "attached"; stdin: number }
  /** To `attach`: there is no such run here. */
  | { t: "unknown"; id: string; runner: string }
  /** How much of its stdin the command has taken so far. The laptop stays only a little ahead of it. */
  | { t: "stdinOk"; taken: number }
  /** Something to bring back. A file's body may come in several frames, the last without `more`. */
  | { t: "file"; path: string; kind: "file" | "link" | "missing"; mode: number; more?: boolean }
  /** Before the files, if the run asked for its changes. */
  | { t: "changes"; changes: Changes }
  /** That was the last file. */
  | { t: "sent" }
  /** To `here`. */
  | { t: "use"; use: Use }
  /** To `close`. */
  | { t: "closed"; ok: boolean }
  /** To `prepareSave`. */
  | { t: "ready" };
export type ToMachine =
  | { t: "open"; project: { key: string; name: string } }
  | { t: "run"; id: string; req: RunRequest }
  /** A command in the folder that a failed run left, as another run with a name of its own. */
  | {
      t: "look";
      id: string;
      into: string;
      argv: string[];
      env: Record<string, string>;
      tty: Size | null;
      maxMs: number;
    }
  /** `from`: how many bytes of the journal the laptop has. */
  | { t: "attach"; id: string; from: number }
  | { t: "got"; to: number }
  /** Sends what the run was asked to bring back, but for the files that have arrived already. One that broke off goes on from
   * byte `at`. */
  | { t: "fetch"; skip: string[]; part?: { path: string; at: number } }
  | { t: "done" }
  | { t: "cancel"; id: string }
  | { t: "buildBase"; req: BaseRequest }
  | { t: "stdin" }
  | { t: "stdinEnd" }
  | ({ t: "resize" } & Size)
  | { t: "signal"; name: "SIGINT" | "SIGTERM" }
  /** The daemon says this every few seconds; without it the machine takes the laptop for gone. `busy`: a command is there that
   * the machine doesn't know of yet. `closing`: whether the daemon is about to delete it; if not, one that the daemon had closed
   * opens again. The rest is what to do alone: go after `idle`, hold results for `lost`, both in ms. */
  | { t: "here"; busy: boolean; closing: boolean; idle: number; lost: number; watcher: boolean }
  /** What are you doing? Answered as `here` is, but it doesn't count as the laptop's word that it is there. */
  | { t: "how" }
  /** Take nothing new, if nothing is going on. Unless this goes on and the machine is deleted, it opens again after a few
   * minutes. `check`: it isn't the daemon that asks, so the daemon's word doesn't open it. */
  | { t: "close"; check?: boolean }
  | { t: "reopen" }
  /** Clear away what runs left, for the machine to be saved. Only after `close`. */
  | { t: "prepareSave" }
  /** Have Ubuntu updated. Not answered: `use` says when it is over. */
  | { t: "update" }
  /** Switch yourself off. */
  | { t: "off" };

/** Where the runner listens, on the machine. */
export const RUNNER_SOCKET = "/run/heatpipe/runner.sock";

export const MAX_BODY = 64 * 1024 * 1024;
const MAX_HEADER = 4 * 1024 * 1024;
const NONE = new Uint8Array();

export function encode(msg: object, body: Uint8Array = NONE): Uint8Array {
  if (body.length > MAX_BODY) throw new Error(`a frame of ${body.length} bytes is too large`);
  const header = Buffer.from(JSON.stringify(msg));
  const out = Buffer.allocUnsafe(8 + header.length + body.length);
  out.writeUInt32BE(header.length, 0);
  out.writeUInt32BE(body.length, 4);
  out.set(header, 8);
  out.set(body, 8 + header.length);
  return out;
}

export class FrameReader<M = ToLaptop | ToMachine> {
  #chunks: Buffer[] = [];
  #held = 0;

  /** Bytes of a frame that isn't complete yet. */
  get held(): number {
    return this.#held;
  }

  /** The frames this chunk completes, each with all the bytes it took. Their bodies are copies, so the chunk can be reused. */
  push(chunk: Uint8Array): { msg: M; body: Uint8Array; bytes: number }[] {
    this.#chunks.push(Buffer.from(chunk));
    this.#held += chunk.length;
    const frames: { msg: M; body: Uint8Array; bytes: number }[] = [];
    while (this.#held >= 8) {
      const lengths = this.#peek(8);
      const header = lengths.readUInt32BE(0);
      const body = lengths.readUInt32BE(4);
      if (header > MAX_HEADER)
        throw new Error(`expected heatpipe's runner, but got: ${this.#peek(300).toString().trim()}`);
      if (body > MAX_BODY) throw new Error(`a frame of ${body} bytes is too large`);
      const whole = 8 + header + body;
      if (this.#held < whole) break;
      const frame = this.#peek(whole);
      this.#drop(whole);
      const msg = JSON.parse(frame.toString("utf8", 8, 8 + header));
      frames.push({ msg, body: frame.subarray(8 + header, whole), bytes: whole });
    }
    return frames;
  }

  /** The first bytes held, joined only as far as asked. */
  #peek(n: number): Buffer {
    if (this.#chunks[0]!.length < n && this.#chunks.length > 1) {
      let have = 0;
      let count = 0;
      while (have < n && count < this.#chunks.length) have += this.#chunks[count++]!.length;
      this.#chunks.splice(0, count, Buffer.concat(this.#chunks.slice(0, count)));
    }
    return this.#chunks[0]!.subarray(0, n);
  }

  #drop(n: number): void {
    const rest = this.#chunks[0]!.subarray(n);
    if (rest.length > 0) this.#chunks[0] = rest;
    else this.#chunks.shift();
    this.#held -= n;
  }
}
