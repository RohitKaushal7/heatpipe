import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { BaseInfo, ErrorCode, RunRequest, ToLaptop } from "../shared/protocol.ts";
import type { Wire } from "../shared/wire.ts";
import type { ProjectDirs } from "./dirs.ts";
import type { Running } from "./exec.ts";
import { type Journal, openJournal } from "./journal.ts";
import { dropRunDir, MismatchError, RUNS } from "./layer.ts";
import { InstallError, type Known, type Ran, runRequest } from "./run.ts";
import type { Store } from "./store.ts";
import { ToolsError } from "./tools.ts";

type Laptop = Pick<Wire<unknown, ToLaptop>, "send" | "raw">;
export type Place = { project: ProjectDirs; store: Store; base: BaseInfo | null };

/** One command, from the moment it was asked for until the laptop has everything it left. No connection owns it: it goes on
 * without one, and the latest that asked for it hears about it. */
export class Run {
  readonly since = Date.now();
  /** When the command ended, as performance.now() counts. */
  endedAt = Number.POSITIVE_INFINITY;
  /** Bytes of stdin that have arrived. */
  stdinGot = 0;
  over = false;
  #took = 0;
  #journal: Journal;
  #started: Running[] = []; // (the install, if there was one, then the command)
  #command: Running | null = null;
  #early: ((r: Running) => void)[] = []; // (stdin and signals that came before the command had started)
  #ran: Ran | null = null;
  #laptop: Laptop | null = null;
  #reading: AbortController | null = null;
  #cancelled = false;
  #stopped: { code: ErrorCode; message: string } | null = null;
  readonly #work: Promise<void>;

  constructor(
    readonly id: string,
    readonly place: Place,
    readonly dir: string,
    req: RunRequest,
    body: Uint8Array,
  ) {
    this.#journal = openJournal(path.join(dir, "journal"));
    this.#work = this.#go(req, body);
  }

  async #go(req: RunRequest, body: Uint8Array): Promise<void> {
    const { project, store, base } = this.place;
    let clock: Timer | undefined;
    const say = (msg: ToLaptop, bytes?: Uint8Array) =>
      this.#journal.add(msg, bytes).catch((e) => this.#stop(reasonFor(e), "SIGKILL"));
    let last: ToLaptop;
    try {
      this.#ran = await runRequest(this.dir, project, store, base, req, body, say, (r, isCommand) => {
        this.#started.push(r);
        if (this.#cancelled || this.#stopped) return r.signal("SIGKILL");
        if (!isCommand) return;
        this.#command = r;
        for (const what of this.#early.splice(0)) what(r);
        clock = setTimeout(() => {
          const message = `The command was stopped after ${spell(req.maxMs)}, the longest it may take. Allow more with --max, or max_run_hours in the account's config.`;
          this.#stop({ code: "time", message }, "SIGTERM");
          clock = setTimeout(() => r.signal("SIGKILL"), 10_000);
        }, req.maxMs);
      });
      last = { t: "exit", ...this.#ran.ended };
    } catch (e) {
      last = { t: "error", ...reasonFor(e as Error) };
    }
    clearTimeout(clock);
    if (this.#stopped) last = { t: "error", ...this.#stopped };
    await this.#journal.add(last, undefined, { last: true });
    this.#journal.end();
    this.over = true;
    this.endedAt = performance.now();
  }

  #stop(why: { code: ErrorCode; message: string }, how: "SIGTERM" | "SIGKILL"): void {
    this.#stopped ??= why;
    this.#started.at(-1)?.signal(how);
  }

  get state(): "running" | "waiting" {
    return this.over ? "waiting" : "running";
  }
  /** Stops the command; what it said and why it ended stay for the laptop. */
  giveUp(): void {
    const message = "The command was stopped an hour after your laptop left. This is what it had said until then.";
    this.#stop({ code: "time", message }, "SIGTERM");
    setTimeout(() => this.over || this.#started.at(-1)?.signal("SIGKILL"), 10_000).unref();
  }

  /** From now on this connection hears from the run, from byte `from` of its journal on, and it alone passes on stdin. */
  follow(laptop: Laptop, from: number): void {
    this.#reading?.abort();
    this.#laptop = laptop;
    const reading = new AbortController();
    this.#reading = reading;
    void (async () => {
      for await (const chunk of this.#journal.read(from, reading.signal)) if (!(await laptop.raw(chunk))) return;
    })().catch((e) => laptop.send({ t: "error", code: "internal", message: e.message }));
  }
  /** The connection is gone. If another has taken over, that changes nothing. */
  leave(laptop: Laptop): void {
    if (this.#laptop !== laptop) return;
    this.#reading?.abort();
    this.#laptop = null;
  }
  isFollowedBy = (laptop: Laptop) => this.#laptop === laptop;

  got = (to: number) => this.#journal.got(to);

  #tell(what: (r: Running) => void): void {
    if (this.#command) what(this.#command);
    else this.#early.push(what);
  }
  stdin(body: Uint8Array): void {
    this.stdinGot += body.length;
    this.#tell(
      (r) =>
        void r.stdin(body).then(() => {
          this.#took += body.length;
          return this.#laptop?.send({ t: "stdinOk", taken: this.#took });
        }),
    );
  }
  stdinEnd = () => this.#tell((r) => r.stdinEnd());
  /** To what runs now, be it still the install. */
  signal(name: "SIGINT" | "SIGTERM"): void {
    if (this.#started.length > 0) this.#started.at(-1)!.signal(name);
    else this.#early.push((r) => r.signal(name));
  }

  async sendFiles(known: Known, laptop: Laptop): Promise<void> {
    await this.#ran?.sendFiles(known, async (m, b) => {
      if (!(await laptop.send(m, b))) throw new Error("the laptop left");
    });
  }

  /** Stops it if it is still going, and removes everything it left. */
  async drop(): Promise<void> {
    this.#cancelled = true;
    this.#reading?.abort();
    for (const r of this.#started) r.signal("SIGKILL");
    this.#journal.got(Number.POSITIVE_INFINITY); // (a command that waits for a reader waits no longer)
    await this.#work;
    await this.#journal.close();
    await dropRunDir(this.dir);
  }
}

export class ClosingError extends Error {
  constructor() {
    super("This machine is closing. Ask for another.");
  }
}

const spell = (ms: number) =>
  ms >= 3_600_000 ? `${Number((ms / 3_600_000).toFixed(1))} hours` : `${Math.max(1, Math.round(ms / 60_000))} min`;

export function reasonFor(e: Error): { code: ErrorCode; message: string } {
  if ((e as NodeJS.ErrnoException).code === "ENOSPC" || /No space left on device|ENOSPC/.test(e.message))
    return { code: "disk", message: "The machine's disk is full, so this couldn't go on." };
  if (e instanceof ClosingError) return { code: "closing", message: e.message };
  const kinds = [
    [MismatchError, "mismatch"],
    [InstallError, "install"],
    [ToolsError, "tools"],
  ] as const;
  const code = kinds.find(([kind]) => e instanceof kind)?.[1] ?? "internal";
  return { code, message: e.message };
}

/** The runs there are on this machine, and since when there are none. */
export class Runs {
  readonly #all = new Map<string, Run>();
  #usedAt = performance.now();
  /** The machine is about to go. */
  closing = false;

  get inUse(): boolean {
    return this.#all.size > 0;
  }
  get idleFor(): number {
    return this.inUse ? 0 : performance.now() - this.#usedAt;
  }
  used(): void {
    this.#usedAt = performance.now();
  }

  async start(id: string, place: Place, req: RunRequest, body: Uint8Array): Promise<Run> {
    if (!/^[a-z0-9]{4,12}$/.test(id)) throw new Error(`"${id}" can't be a run's name`);
    if (this.closing) throw new ClosingError();
    if (this.#all.has(id)) throw new Error(`There is a run ${id} already.`);
    const dir = path.join(RUNS, id);
    this.#all.set(id, null as unknown as Run); // (taken from now on)
    try {
      await mkdir(dir, { recursive: true });
      const run = new Run(id, place, dir, req, body);
      this.#all.set(id, run);
      return run;
    } catch (e) {
      this.#all.delete(id);
      this.used();
      throw e;
    }
  }
  get = (id: string): Run | null => this.#all.get(id) ?? null;
  list = (): Run[] => [...this.#all.values()].filter(Boolean);
  /** Forgets it at once, so that nobody can ask for it again, and clears it away. */
  async drop(id: string): Promise<void> {
    const run = this.get(id);
    if (!run) return;
    this.#all.delete(id);
    this.used();
    await run.drop();
  }
}
