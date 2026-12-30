import { readFileSync } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import type { Load, RunLoad } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";

// How busy this machine is, and with what. The kernel counts anyway; it is read once a second, in well under a millisecond.

/** /proc and /sys. Null for a file that isn't there, or no longer. */
export type Files = { read(file: string): string | null };
export const kernel: Files = {
  read(file) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  },
};

const STEP = 5;
const STEPS = 30;
const MINUTES = 60;
const PAGE = 4096;
/** How many steps back what others use is told from. */
const OTHERS = 6;

/** Averages over stretches of time that are numbered from the machine's start. */
type Stretch = { n: number; seconds: number; sum: number; most: number; ram: number };
function add(to: Stretch[], n: number, seconds: number, cores: number, ram: number, keep: number): void {
  let last = to.at(-1);
  if (last?.n !== n) {
    last = { n, seconds: 0, sum: 0, most: 0, ram: 0 };
    to.push(last);
    if (to.length > keep) to.shift();
  }
  last.seconds += seconds;
  last.sum += cores * seconds;
  last.most = Math.max(last.most, cores);
  last.ram = Math.max(last.ram, ram);
}
const short = (n: number) => Math.round(n * 1000) / 1000;
const average = (s: Stretch) => short(s.sum / s.seconds);

/** user nice system idle iowait irq softirq steal: what each core has done since the start, and how much of that was nothing. */
function coreTimes(stat: string, only: Set<number> | null): { all: number; idle: number }[] {
  return [...stat.matchAll(/^cpu(\d+) (.*)$/gm)].flatMap(([, n, line]) => {
    if (only && !only.has(Number(n))) return [];
    const t = line!.trim().split(/\s+/).slice(0, 8).map(Number);
    return { all: t.reduce((a, b) => a + b, 0), idle: (t[3] ?? 0) + (t[4] ?? 0) };
  });
}
/** There since heatpipe's container was made, and only in that. */
const IN_BOX = "/etc/heatpipe/box";
/** Where the kernel says what the container this is in may use, if it is in one. Everything in /proc is about the whole machine. */
const OWN = "/sys/fs/cgroup";
/** Which cores that is, as "0-3,6". Null for all of them. */
function coresOf(list: string | null): Set<number> | null {
  if (!list?.trim()) return null;
  const all = new Set<number>();
  for (const part of list.trim().split(",")) {
    const [from, to = from] = part.split("-").map(Number);
    for (let n = from!; n <= to!; n++) all.add(n);
  }
  return all;
}
/** In use and in all, in bytes. */
export function memoryHere(files: Files = kernel): { ram: number; ramOf: number } | null {
  const info = files.read("/proc/meminfo") ?? "";
  const [all, free] = [kilobytes(info, "MemTotal"), kilobytes(info, "MemAvailable")];
  if (all === null || free === null) return null;
  const most = Number.parseInt(files.read(`${OWN}/memory.max`) ?? "", 10); // ("max" is no number)
  if (!(most < all)) return { ram: all - free, ramOf: all };
  // What was read from files and not again since is given back when somebody needs it.
  const spare = /^inactive_file (\d+)$/m.exec(files.read(`${OWN}/memory.stat`) ?? "")?.[1] ?? 0;
  return { ram: Math.max(0, Number(files.read(`${OWN}/memory.current`)) - Number(spare)), ramOf: most };
}
/** How often the kernel has ended a program here because there was no memory left. */
export function timesOutOfMemory(files: Files = kernel): number {
  const said = files.read(`${OWN}/memory.events`) ?? files.read("/proc/vmstat") ?? "";
  return Number(/^oom_kill (\d+)$/m.exec(said)?.[1] ?? 0);
}
const kilobytes = (text: string, name: string) => {
  const found = new RegExp(`^${name}:\\s*(\\d+) kB`, "m").exec(text);
  return found ? Number(found[1]) * 1024 : null;
};

/** `had`: when the kernel ended a program of it for lack of memory, what it had then, in bytes. */
type Followed = { had: number | null } & {
  cgroup: string;
  usec: number;
  at: number;
  cores: number | null;
  ram: number;
  most: number;
} & {
  recent: Stretch[];
  on: number[];
};

export function makeLoad(files: Files = kernel, now: () => number = () => performance.now()) {
  let before: { cores: ReturnType<typeof coreTimes>; at: number } | null = null;
  /** The whole machine this container is on: all its cores together, and what the container itself has used. */
  let wholeBefore: { busy: number; all: number; own: number; at: number } | null = null;
  const others: Stretch[] = [];
  let cpus = 0;
  let last: Pick<Load, "cores" | "ram" | "ramOf"> | null = null;
  let up = 0;
  /** The first minute isn't a whole one: nobody looked at its beginning. */
  let firstMinute: number | null = null;
  const recent: Stretch[] = [];
  const minutes: Stretch[] = [];
  const runs = new Map<string, Followed>();
  const minute = () => times().minute / 1000;

  const usage = (cgroup: string) => {
    const found = /^usage_usec (\d+)/m.exec(files.read(`${cgroup}/cpu.stat`) ?? "");
    return found ? Number(found[1]) : null;
  };
  const numbers = (file: string) => (files.read(file) ?? "").split("\n").filter(Boolean);
  /** What its processes have for themselves. What they share, as the programs' own code, belongs to nobody. */
  const memory = (cgroup: string) =>
    numbers(`${cgroup}/cgroup.procs`).reduce((sum, pid) => {
      const [, resident, shared] = (files.read(`/proc/${pid}/statm`) ?? "0 0 0").split(" ").map(Number);
      return sum + Math.max(0, resident! - shared!) * PAGE;
    }, 0);
  const places = (cgroup: string) => {
    const on = new Set<number>();
    for (const thread of numbers(`${cgroup}/cgroup.threads`)) {
      const stat = files.read(`/proc/${thread}/stat`);
      // (after its name, which can have anything in it: the state first, the core as the 37th)
      const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields?.[0] === "R") on.add(Number(fields[36]));
    }
    return [...on].sort((a, b) => a - b);
  };
  const look = (r: Followed) => {
    const [usec, at] = [usage(r.cgroup), now()];
    if (usec === null || at <= r.at) return;
    const seconds = (at - r.at) / 1000;
    r.cores = short((usec - r.usec) / 1e6 / seconds);
    r.ram = memory(r.cgroup);
    r.on = places(r.cgroup);
    r.most = Math.max(r.most, r.ram);
    Object.assign(r, { usec, at });
    add(r.recent, Math.floor(up / STEP), seconds, r.cores, r.ram, STEPS);
  };

  let outs = timesOutOfMemory(files);
  /** How many programs the kernel has ended for lack of memory since this was asked last. */
  const countOuts = (): number => {
    const all = timesOutOfMemory(files);
    const since = Math.max(0, all - outs);
    outs = all;
    return since;
  };
  /** What it had when there was no memory left: whatever the others hadn't, more or less. It is looked at once a second, and may have taken a lot
   * since. */
  const mostOf = (r: Followed): number => {
    const others = [...runs.values()].reduce((sum, x) => sum + (x === r ? 0 : x.ram), 0);
    return Math.max(r.most, Math.round(0.9 * Math.max(0, (memoryHere(files)?.ramOf ?? 0) - others)));
  };
  const lookAround = (stat: string, at: number) => {
    if (files.read(IN_BOX) === null) return;
    const cores = coreTimes(stat, null);
    const [all, idle] = [cores.reduce((n, c) => n + c.all, 0), cores.reduce((n, c) => n + c.idle, 0)];
    const own = usage(OWN);
    if (own === null || cores.length === 0) return;
    const [was, now] = [wholeBefore, { busy: all - idle, all, own, at }];
    if (was && at <= was.at) return;
    wholeBefore = now;
    if (!was || now.all <= was.all) return;
    cpus = cores.length;
    const seconds = (at - was.at) / 1000;
    const busy = ((now.busy - was.busy) / (now.all - was.all)) * cpus;
    const its = (now.own - was.own) / 1e6 / seconds;
    add(others, Math.floor(up / STEP), seconds, Math.max(0, busy - its), 0, OTHERS);
  };

  return {
    /** Once a second. */
    tick(): void {
      const [stat, uptime] = [files.read("/proc/stat"), files.read("/proc/uptime")];
      up = Number.parseFloat(uptime ?? "0");
      const at = now();
      const cores = coreTimes(stat ?? "", coresOf(files.read(`${OWN}/cpuset.cpus.effective`)));
      const memory = memoryHere(files);
      if (cores.length > 0 && memory && !(before && at <= before.at)) {
        const n = Math.floor(up / minute());
        firstMinute ??= n;
        if (before && before.cores.length === cores.length) {
          const was = before;
          const shares = cores.map((c, i) => {
            const all = c.all - was.cores[i]!.all;
            const busy = all - (c.idle - was.cores[i]!.idle);
            return all > 0 ? short(Math.min(1, Math.max(0, busy / all))) : 0;
          });
          const [busy, seconds] = [shares.reduce((a, b) => a + b, 0), (at - was.at) / 1000];
          last = { cores: shares, ...memory };
          add(recent, Math.floor(up / STEP), seconds, busy, last.ram, STEPS);
          if (n > firstMinute) add(minutes, n, seconds, busy, last.ram, MINUTES + 1);
        }
        before = { cores, at };
      }
      lookAround(stat ?? "", at);
      // The kernel ends the largest program there is, so it is one of the run that had the most when it was looked at last.
      const largest = [...runs.values()].filter((r) => r.had === null).sort((a, b) => b.ram - a.ram);
      for (const r of largest.slice(0, countOuts())) r.had = mostOf(r);
      for (const r of runs.values()) look(r);
    },
    /** Undefined until it was looked at twice. */
    machine(): Load | undefined {
      if (!last) return undefined;
      const whole = minutes.filter((m) => m.n < Math.floor(up / minute())).slice(-MINUTES);
      const newest = whole.at(-1);
      const seconds = others.reduce((n, s) => n + s.seconds, 0);
      const free = kilobytes(files.read("/proc/meminfo") ?? "", "MemAvailable");
      return {
        ...last,
        ...(seconds > 0 && free !== null
          ? { whole: { cpus, ramFree: free, others: short(others.reduce((n, s) => n + s.sum, 0) / seconds) } }
          : {}),
        recent: recent.map((s) => [average(s), s.ram]),
        minutes: whole.map((s) => ({ n: s.n, cores: average(s), most: short(s.most), ram: s.ram })),
        minutesAgo: newest ? Math.round((up - (newest.n + 1) * minute()) * 1000) : 0,
      };
    },
    run(id: string): RunLoad | undefined {
      const r = runs.get(id);
      if (!r || r.cores === null) return undefined;
      return { cores: r.cores, ram: r.ram, recent: r.recent.map(average), on: r.on };
    },
    /** What a run had, in bytes, if the kernel ended a program of it for lack of memory, and it failed. Null if not: one that dealt with it has
     * nothing to explain, and what happened to others isn't its concern. */
    ranOut(id: string, code: number): number | null {
      const r = runs.get(id);
      if (!r || code === 0) return null;
      // (one that ends in the same second is the one: nobody has looked since)
      if (countOuts() > 0) r.had = mostOf(r);
      return r.had;
    },
    /** From its start, so that nothing it does is missed. */
    follow(id: string, cgroup: string): void {
      const from = { usec: usage(cgroup) ?? 0, at: now() };
      runs.set(id, { cgroup, had: null, ...from, cores: null, ram: 0, most: 0, recent: [], on: [] });
    },
    /** All it used, and the most memory it had while it was looked at. Forgets it. */
    end(id: string): { cpuMs: number; ram: number } | null {
      const r = runs.get(id);
      if (!r) return null;
      runs.delete(id);
      const usec = usage(r.cgroup);
      return usec === null ? null : { cpuMs: Math.round(usec / 1000), ram: Math.max(r.most, memory(r.cgroup)) };
    },
  };
}
export type Loads = ReturnType<typeof makeLoad>;

/** A cgroup for one run inside the runner's own, or null where there can't be one. Nothing in it is limited: the kernel counts
 * what everything in it did, also a program that lived for a millisecond. */
export async function runCgroup(id: string, files: Files = kernel): Promise<string | null> {
  const own = /^0::(\/.*)$/m.exec(files.read("/proc/self/cgroup") ?? "")?.[1];
  if (!own) return null;
  const dir = `/sys/fs/cgroup${own === "/" ? "" : own}/run-${id}`;
  try {
    await mkdir(dir);
  } catch {
    return null;
  }
  if (files.read(`${dir}/cpu.stat`)?.includes("usage_usec")) return dir;
  await rmdir(dir).catch(() => {});
  return null;
}
/** Once everything in it has ended, which can take the kernel a moment. */
export async function dropCgroup(dir: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const left = await rmdir(dir).then(
      () => null,
      (e: NodeJS.ErrnoException) => e.code,
    );
    if (left !== "EBUSY") return;
    await Bun.sleep(20 * (i + 1));
  }
}
