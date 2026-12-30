import { mkdirSync } from "node:fs";
import path from "node:path";
import type { BaseInfo, ErrorCode, RunRequest, Size, ToLaptop, ToMachine } from "../shared/protocol.ts";

import { times } from "../shared/times.ts";
import type { Wire } from "../shared/wire.ts";
import { isBox, type ProjectDirs } from "./dirs.ts";
import type { Running } from "./exec.ts";
import { type Journal, openJournal } from "./journal.ts";
import { dropRunDir, MismatchError, RUNS } from "./layer.ts";
import { dropCgroup, type Loads, makeLoad, memoryHere, runCgroup, timesOutOfMemory } from "./load.ts";
import { InstallError, type Known, type Ran, runIn, runRequest } from "./run.ts";
import type { Store } from "./store.ts";
import { ToolsError } from "./tools.ts";

/** What a run does, up to its command's end. */
type Work = (
  say: (msg: ToLaptop, body?: Uint8Array) => Promise<void>,
  onStart: (r: Running, isCommand: boolean) => void,
  gone: AbortSignal,
  cgroup: string | null,
) => Promise<Ran>;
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
  /** Ends the wait for work that has no process to stop yet, as a setup script that hangs. */
  readonly #cut = Promise.withResolvers<never>();
  readonly #gone = new AbortController();
  /** Since when a failed run's folder is held, as performance.now() counts. */
  keptAt = Number.POSITIVE_INFINITY;
  /** How many look into it at the moment. */
  visitors = 0;
  /** When something was last typed or printed, if it has a terminal. */
  #movedAt = performance.now();
  #warned = false;
  readonly #work: Promise<void>;
  /** What is done for it, which can go on for a while after a cut. */
  #working: Promise<Ran> | null = null;

  constructor(
    readonly id: string,
    readonly project: string,
    readonly dir: string,
    readonly how: { maxMs: number; tty: Size | null; keep: boolean },
    work: Work,
    readonly loads: Loads,
  ) {
    this.#cut.promise.catch(() => {});
    this.#journal = openJournal(path.join(dir, "journal"));
    this.#work = this.#go(work);
  }

  async #go(work: Work): Promise<void> {
    const { maxMs } = this.how;
    let clock: Timer | undefined;
    const say = (msg: ToLaptop, bytes?: Uint8Array) => {
      if (msg.t === "out") this.#moved();
      return this.#say(msg, bytes);
    };
    let last: ToLaptop;
    let cgroup: string | null = null;
    let ranOut = 0;
    try {
      // From here, because an install before the command can hang too.
      clock = setTimeout(() => {
        const message = `The command was stopped after ${spell(maxMs)}, which is the time limit. To allow more, use --max, or max_run_hours in the account's configuration.`;
        this.#stop({ code: "time", message }, "SIGTERM");
        clock = setTimeout(() => this.#started.at(-1)?.signal("SIGKILL"), 10_000);
      }, maxMs);
      const onStart = (r: Running, isCommand: boolean) => {
        this.#started.push(r);
        if (this.#cancelled || this.#stopped) return r.signal("SIGKILL");
        if (!isCommand) return;
        this.#command = r;
        for (const what of this.#early.splice(0)) what(r);
      };
      ranOut = timesOutOfMemory();
      cgroup = await runCgroup(this.id);
      if (cgroup) this.loads.follow(this.id, cgroup);
      this.#working = work(say, onStart, this.#gone.signal, cgroup);
      this.#ran = await Promise.race([this.#working, this.#cut.promise]);
      last = { t: "exit", ...this.#ran.ended };
    } catch (e) {
      last = { t: "error", ...reasonFor(e as Error) };
    }
    clearTimeout(clock);
    // What it had when the kernel ended a program of it for lack of memory. Null if that isn't why it failed.
    let had: number | null = null;
    if (last.t === "exit" && last.code !== 0)
      if (cgroup) had = this.loads.ranOut(this.id, last.code);
      else if (timesOutOfMemory() > ranOut) had = 0; // (nobody can tell the runs apart here)
    const used = this.loads.end(this.id);
    if (used && had !== null) used.ram = Math.max(used.ram, had);
    if (cgroup) void Promise.allSettled([this.#working]).then(() => dropCgroup(cgroup!));
    // (a command that was over before anyone looked has no memory to speak of)
    if (last.t === "exit" && used) last = { ...last, cpuMs: used.cpuMs, ram: used.ram || undefined };
    if (had !== null) await this.#say({ t: "log", line: await outOfMemory(used?.ram) });
    if (this.#stopped) last = { t: "error", ...this.#stopped, ran: this.#ran !== null };
    await this.#journal.add(last, undefined, { last: true });
    this.#journal.end();
    this.over = true;
    this.endedAt = performance.now();
  }

  #say = (msg: ToLaptop, bytes?: Uint8Array) =>
    this.#journal.add(msg, bytes).catch((e) => this.#stop(reasonFor(e), "SIGKILL"));
  #moved(): void {
    this.#movedAt = performance.now();
    this.#warned = false;
  }
  /** Closes a shell that somebody has forgotten, `idle` ms after the last key or the last thing it printed. */
  closeIfQuiet(idle: number): void {
    if (!this.how.tty || this.over || !this.#command) return;
    const quiet = performance.now() - this.#movedAt;
    if (quiet >= idle) {
      const message = `The shell was closed because nothing was typed or printed for ${spell(idle)}.`;
      this.#stop({ code: "time", message }, "SIGKILL");
    } else if (quiet >= idle - times().shellWarn && !this.#warned) {
      this.#warned = true;
      const text = `\r\nheatpipe: this shell has been quiet for a while. It will close in ${spell(times().shellWarn)}.\r\n`;
      void this.#say({ t: "out", stream: 1 }, Buffer.from(text));
    }
  }

  #stop(why: { code: ErrorCode; message: string }, how: "SIGTERM" | "SIGKILL"): void {
    this.#stopped ??= why;
    this.#gone.abort();
    if (this.#started.length > 0) this.#started.at(-1)!.signal(how);
    else this.#cut.reject(new Error(why.message));
  }

  get state(): "running" | "waiting" | "kept" {
    if (this.keptAt !== Number.POSITIVE_INFINITY) return "kept";
    return this.over ? "waiting" : "running";
  }
  /** The laptop has everything. True if the folder is to stay all the same: it was asked for, and the command failed. */
  hold(): boolean {
    if (!this.how.keep || !this.#ran || this.#ran.ended.code === 0) return false;
    this.keptAt = performance.now();
    this.#laptop = null;
    return true;
  }
  get enter(): Ran["enter"] | null {
    return this.state === "kept" ? this.#ran!.enter : null;
  }
  /** Stops the command; what it said and why it ended stay for the laptop. */
  giveUp(): void {
    const message =
      "The command was stopped because your laptop was away for an hour. This is its output up to that point.";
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
    this.#moved();
    this.stdinGot += body.length;
    this.#tell(
      (r) =>
        void r.stdin(body).then(() => {
          this.#took += body.length;
          return this.#laptop?.send({ t: "stdinOk", taken: this.#took });
        }),
    );
  }
  resize = (size: Size) => this.#tell((r) => r.resize(size));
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
    this.#gone.abort();
    this.#reading?.abort();
    for (const r of this.#started) r.signal("SIGKILL");
    this.#journal.got(Number.POSITIVE_INFINITY); // (a command that waits for a reader waits no longer)
    await this.#work;
    await this.#working?.catch(() => {}); // (it would make the folder again)
    await this.#journal.close();
    await dropRunDir(this.dir);
  }
}

export class ClosingError extends Error {
  constructor() {
    super("This machine is shutting down. Use another one.");
  }
}

async function outOfMemory(had?: number): Promise<string> {
  const of = memoryHere()?.ramOf;
  const gb = (n: number) => `${Number((n / 1024 ** 3).toFixed(1))} GB`;
  const next = had ? ` The run had ${gb(had)}. The next time, heatpipe waits until there is more.` : "";
  const more = (await isBox()) ? " To allow more, raise memory in the account's configuration." : "";
  return `the machine${of ? ` (${gb(of)})` : ""} ran out of memory during this run, so the kernel killed a program.${next}${more}`;
}

export const spell = (ms: number) =>
  ms >= 3_600_000 ? `${Number((ms / 3_600_000).toFixed(1))} hours` : `${Math.max(1, Math.round(ms / 60_000))} min`;

export function reasonFor(e: Error): { code: ErrorCode; message: string } {
  if ((e as NodeJS.ErrnoException).code === "ENOSPC" || /No space left on device|ENOSPC/.test(e.message))
    return { code: "disk", message: "The machine's disk is full, so the command couldn't continue." };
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
  /** The machine is about to go, by whose word, and since when. */
  #closed: { by: "daemon" | "check" | "itself"; at: number } | null = null;
  constructor(
    readonly root = RUNS,
    readonly loads = makeLoad(),
  ) {}

  get inUse(): boolean {
    return this.#all.size > 0;
  }
  get closing(): boolean {
    return this.#closed !== null;
  }
  get closedFor(): number {
    return this.#closed ? performance.now() - this.#closed.at : 0;
  }
  close(by: "daemon" | "check" | "itself"): void {
    this.#closed = { by, at: performance.now() };
  }
  /** `by`: only if it was closed by that. Somebody else may have closed it since. */
  reopen(by?: "daemon" | "check" | "itself"): void {
    if (!by || this.#closed?.by === by) this.#closed = null;
  }
  /** What the daemon says about it every few seconds. */
  daemonIsClosing(yes: boolean): void {
    if (this.#closed?.by !== "daemon") return;
    if (yes) this.close("daemon");
    else this.reopen();
  }
  get idleFor(): number {
    return this.inUse ? 0 : performance.now() - this.#usedAt;
  }
  used(): void {
    this.#usedAt = performance.now();
  }

  /** Knows it at once, with nothing in between: a connection that broke right after this asks for it on the next. */
  #add(id: string, project: string, how: Run["how"], work: (dir: string) => Work): Run {
    if (!/^[a-z0-9]{4,12}$/.test(id)) throw new Error(`"${id}" can't be a run's name`);
    if (this.closing) throw new ClosingError();
    if (this.#all.has(id)) throw new Error(`There is a run ${id} already.`);
    const dir = path.join(this.root, id);
    mkdirSync(dir, { recursive: true });
    const run = new Run(id, project, dir, how, work(dir), this.loads);
    this.#all.set(id, run);
    return run;
  }
  start(id: string, place: Place, req: RunRequest, body: Uint8Array): Run {
    const { project, store, base } = place;
    const { maxMs, tty, keep } = req;
    return this.#add(
      id,
      project.key,
      { maxMs, tty, keep },
      (dir) => (say, onStart, gone, cgroup) =>
        runRequest(dir, project, store, base, req, body, say, onStart, gone, cgroup),
    );
  }
  /** A command in the folder that a failed run left. */
  look(msg: Extract<ToMachine, { t: "look" }>): Run {
    const { id, into, argv, env, tty, maxMs } = msg;
    const kept = this.get(into);
    const enter = kept?.enter;
    if (!kept || !enter)
      throw new Error(
        `There is no folder for run ${into} on this machine. Folders are kept for an hour after a run with --keep has failed.`,
      );
    return this.#add(id, kept.project, { maxMs, tty, keep: false }, () => async (say, onStart, _, cgroup) => {
      kept.visitors++;
      try {
        await say({ t: "started", ms: { apply: 0, verify: 0 } });
        const ended = await runIn({ ...enter, env: { ...enter.env, ...env }, argv, tty, cgroup }, say, onStart);
        return { ended, enter, sendFiles: async () => {} };
      } finally {
        kept.visitors--;
      }
    });
  }
  get = (id: string): Run | null => this.#all.get(id) ?? null;
  list = (): Run[] => [...this.#all.values()];
  /** Forgets it at once, so that nobody can ask for it again, and clears it away. */
  async drop(id: string): Promise<void> {
    const run = this.get(id);
    if (!run) return;
    this.#all.delete(id);
    this.used();
    await run.drop();
  }
}
