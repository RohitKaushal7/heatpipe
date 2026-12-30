import { HERE, type Past } from "../laptop/db.ts";
import type { Status } from "../laptop/messages.ts";
import { pressing } from "./needs.ts";
import { gist, lives, type Today, today } from "./past.ts";
import { clean, cut } from "./sheet.ts";
import { type MachineNow, nowView, type RunNow } from "./views.ts";

// What a program on the desktop shows of heatpipe. Two sizes: a glance, which the daemon keeps in a file for whoever watches it, and
// everything, which `heatpipe status --follow` prints while somebody looks. A change of either that a reader has to know of gets a new `v`.

export type Glance = {
  v: 1;
  /** Of several machines the most pressing. */
  state: "none" | "idle" | "starting" | "running" | "trouble";
  machines: number;
  /** How busy each sixth of the cores is that are at work, in percent. Empty when nobody knows. */
  heat: number[];
  /** What has been running longest, or waiting if nothing runs. */
  first: { command: string; at: number; waits: boolean } | null;
  more: number;
  /** How many wait for room on a machine that is full. They are among the others too. */
  waiting: number;
  /** When the last of them goes, if none has anything to do. */
  goesAt: number | null;
  /** What only a person can put right, and costs money or keeps heatpipe from working. */
  needs: string | null;
};
export type Detail = {
  glance: Glance;
  /** The record has a machine that is up, and no daemon says how it is. */
  silent: boolean;
  needs: string[];
  machines: (Pick<
    MachineNow,
    "name" | "short" | "account" | "own" | "state" | "madeAt" | "about" | "goesAt" | "cpus" | "memory"
  > & {
    /** Of each core, in percent. */
    cores: number[];
    /** In bytes. */
    ram: number | null;
    dollars: number | null;
    runs: {
      /** Null while it waits: then there is nothing to stop by a name. */
      id: string | null;
      command: string;
      project: string;
      at: number;
      cores: number | null;
      waits: RunNow["waitsFor"] | null;
    }[];
  })[];
  today: Today;
  last: { id: string; command: string; project: string; ms: number; endedAt: number; code: number | null }[];
  /** What each account has cost this month, in dollars, in the order they are tried. One that can't be asked is among what `needs` a person. */
  month: { account: string; spent: number; limit: number }[];
};

const NONE: Past = { machines: [], runs: [], minutes: [], routing: [], images: [] };
const CELLS = 6;
const percent = (part: number) => Math.round(Math.min(1, Math.max(0, part)) * 100);
/** (a command can be a whole script: what it is about is enough here) */
const short = (command: string) => cut(clean(gist(command.slice(0, 4000))), 80);
const isWorking = (m: MachineNow, runs: RunNow[]) =>
  m.state === "building" || (m.state === "up" && runs.some((r) => r.machine === m.name && r.state === "runs"));

/** Each stands for its share of the cores. With fewer cores than cells, one core has several. */
function sixths(cores: number[]): number[] {
  if (cores.length === 0) return [];
  return Array.from({ length: CELLS }, (_, i) => {
    const from = Math.floor((i * cores.length) / CELLS);
    const its = cores.slice(from, Math.max(from + 1, Math.floor(((i + 1) * cores.length) / CELLS)));
    return percent(its.reduce((sum, c) => sum + c, 0) / its.length);
  });
}

/** Without `s` there is no daemon, and it goes by the record. */
export function glance(s: Status | null, now: number, p = NONE): Glance {
  const { machines: every, runs } = nowView(s, p, now, null);
  const going = runs.filter((r) => r.state === "runs" || r.state === "waits");
  // One of the person's own is always there. It only counts while heatpipe has something on it.
  const machines = every.filter((m) => !m.own || going.some((r) => r.machine === m.name));
  const working = machines.filter((m) => isWorking(m, runs));
  const [needs = null] = s ? pressing(s) : [];
  const [first] = going;
  let state: Glance["state"] = machines.length > 0 ? "idle" : "none";
  if (machines.some((m) => m.state === "starting")) state = "starting";
  if (working.length > 0) state = "running";
  if (needs) state = "trouble";
  const goes = machines.map((m) => (m.state === "idle" ? m.goesAt : null));
  return {
    ...{ v: 1, state, machines: machines.length },
    heat: sixths(working.flatMap((m) => m.load?.cores ?? [])),
    first: first ? { command: short(first.command), at: Math.round(first.at), waits: first.state === "waits" } : null,
    more: Math.max(0, going.length - 1),
    waiting: going.filter((r) => r.room).length,
    goesAt: state === "idle" && goes.every((at) => at !== null) ? Math.round(Math.max(...goes)) : null,
    needs,
  };
}

export function detail(s: Status | null, p: Past, month: Detail["month"], now: number): Detail {
  const { machines, runs, needs } = nowView(s, p, now, null);
  const dollars = new Map(lives(p, now).map((l) => [l.name, l.dollars]));
  return {
    ...{ glance: glance(s, now, p), silent: s === null && machines.length > 0, needs },
    machines: machines.map((m) => {
      const { name, own, state, madeAt, about, goesAt, cpus, memory, load } = m;
      const cost = dollars.get(name);
      return {
        ...{ name, short: m.short, account: m.account, own, state, madeAt, about, goesAt, cpus, memory },
        ...{ cores: (load?.cores ?? []).map(percent), ram: load?.ram ?? null },
        dollars: own || cost === undefined ? null : Math.round(cost * 1000) / 1000,
        runs: runs
          .filter((r) => r.machine === name && (r.state === "runs" || r.state === "waits"))
          .map((r) => ({
            ...{ id: r.state === "waits" ? null : r.id, command: short(r.command), project: r.project },
            ...{ at: Math.round(r.at), cores: r.load ? Math.round(r.load.cores * 10) / 10 : null },
            waits: r.waitsFor ?? null,
          })),
      };
    }),
    today: today(p, now),
    last: runs
      .filter((r) => (r.state === "over" || r.state === "held") && r.machine !== HERE)
      .slice(0, 3)
      .map((r) => ({
        ...{ id: r.id, command: short(r.command), project: r.project, ms: r.endedAt! - r.at },
        ...{ endedAt: r.endedAt!, code: r.code },
      })),
    month: month.map((m) => ({ ...m, spent: Math.round(m.spent * 100) / 100 })),
  };
}

/** The same as `next`, but with the times of `before` where they are nearly the same: some are worked out from how long ago something was,
 * and would differ by a little each time although nothing has happened. */
export function steady<T>(next: T, before: unknown): T {
  const isTime = (n: unknown): n is number => typeof n === "number" && n > 1e12;
  if (isTime(next) && isTime(before)) return (Math.abs(next - before) < 2000 ? before : next) as T;
  if (typeof next !== "object" || next === null || typeof before !== "object" || before === null) return next;
  if (Array.isArray(next)) return next.map((v, i) => steady(v, (before as unknown[])[i])) as T;
  const old = before as Record<string, unknown>;
  return Object.fromEntries(Object.entries(next).map(([k, v]) => [k, steady(v, old[k])])) as T;
}
