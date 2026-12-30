import type { Load } from "../shared/protocol.ts";
import type { Needs } from "./db.ts";

// Which command gets which machine, which one waits, and when another machine is worth its money. Plain functions of what is known
// at one moment: no clock, no network and no database in here.

const SECOND = 1000;
/** More than its cores: most programs wait for something now and then. */
const CROWDED = 1.5;
/** Nobody is passed by others for longer, in minutes. */
const PASSED = 2;
/** What takes less than this, the last three times, never waits. */
const SMALL = { ms: 20 * SECOND, ram: 2e9 };
/** With so much of its cores in use, a machine is as busy as it gets: what runs there may want more than it has. */
const ALL_BUSY = 0.85;
/** After so many minutes a run counts for what it uses, and this much more. */
const [SETTLED, SPARE] = [1, 1.2];
/** A command has waited for so many minutes before another machine is started for it. */
const BEFORE_MORE = 1;

export type Used = { cores: number; ram: number };
/** `cpus`: it was told to use so many. */
export type Job = { needs: Needs; cpus?: number };
export type Asking = Job & {
  id: string;
  /** Since it first asked, in ms. */
  waited: number;
  /** The machines it may go to at this moment, the first choice first. */
  may: string[];
  /** The accounts that could start one more machine for it. */
  starts?: string[];
  /** It never waits, whatever it needs. */
  isNow?: boolean;
};
/** A command that has a machine. `has`: what it uses, once the machine has said. `for`: since when, in ms. */
export type Going = Job & { has: Used | null; for: number };
/** A machine that is up. */
export type Place = {
  name: string;
  cpus: number;
  ram: number;
  /** What is in use there, and not by heatpipe. */
  others: Used;
  runs: Going[];
  /** Nobody knows how large it is, so it takes whatever comes. */
  isUnknown?: boolean;
};
export type Waits = {
  id: string;
  /** First, second, and so on, among those that could go to the same machines. */
  nth: number;
  /** For how long, as far as anybody can tell. */
  ms: number | null;
  /** Where it will go. */
  place: string;
  /** What that machine is short of. `turn`: of nothing, but its room is kept for one that has waited longer. */
  lacks: "memory" | "cpus" | "turn";
  /** Memory, in bytes. */
  needs: number;
  free: number;
};
export type Plan = {
  give: { id: string; place: string }[];
  wait: Waits[];
  /** The account that is to start one more machine, and how long the wait would be without it. */
  start: { account: string; ms: number | null } | null;
};

/** What is in use on somebody's own machine, and not by heatpipe, of what heatpipe may have there. */
export function othersOn({ cores, ram, ramOf, whole }: Pick<Load, "cores" | "ram" | "ramOf" | "whole">): Used {
  if (!whole) return { cores: 0, ram: 0 };
  return {
    // (the kernel has them on the CPUs that heatpipe can't have, as far as they fit there)
    cores: Math.max(0, whole.others - (whole.cpus - cores.length)),
    ram: Math.max(0, ramOf - ram - whole.ramFree),
  };
}
/** What a command counts for on a machine of this size. */
export function wantOf(j: Job, m: { cpus: number; ram: number }): Used {
  const { cores, ram, seat } = j.needs;
  const as = seat ? Math.min(j.cpus ?? m.cpus, m.cpus) / seat : 1;
  return {
    cores: Math.min(m.cpus, j.cpus ?? (cores === null ? m.cpus / 4 : cores * as)),
    ram: Math.min(m.ram, ram === null ? m.ram / 4 : ram * as),
  };
}
const isSmall = ({ longest, ram }: Needs): boolean =>
  longest !== null && longest < SMALL.ms && ram !== null && ram < SMALL.ram;

const isAllBusy = (m: Place): boolean =>
  sum(m.runs.map((r) => r.has?.cores ?? 0)) + m.others.cores >= ALL_BUSY * m.cpus;
function usedBy(r: Going, m: Place, minute: number): Used {
  const want = wantOf(r, m);
  if (!r.has) return want;
  const { cores, ram } = r.has;
  if (r.for < SETTLED * minute) return { cores: Math.max(want.cores, cores), ram: Math.max(want.ram, ram) };
  // The memory it had the last times it will have again: a test run has the most of it near its end.
  return {
    cores: Math.max(cores * SPARE, isAllBusy(m) ? want.cores : 0),
    ram: Math.max(ram * SPARE, r.needs.isKnown ? want.ram : 0),
  };
}
/** How much longer it takes. One that nobody knows as long again as it has so far, and one that is over its usual time as long again as it is
 * over. A tenth of it in any case: half of all runs take a little longer than usual. */
function restOf(r: Going): number {
  const { ms } = r.needs;
  return Math.max(SECOND, ms === null ? r.for : Math.max(ms / 10, Math.abs(ms - r.for)));
}
/** It doesn't stand in the way of one that needs the whole machine: it is over in a moment, or does next to nothing, as an open shell. */
const isLight = (r: Going, used: Used, m: Place): boolean =>
  isSmall(r.needs) || (used.cores <= m.cpus / 20 && used.ram <= m.ram / 20);

/** A machine as the plan goes on: what is taken there, and until when. */
type At = { m: Place; runs: (Used & { until: number; isLight: boolean })[] };
const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);
const freeOf = ({ m, runs }: At): Used => ({
  cores: CROWDED * m.cpus - m.others.cores - sum(runs.map((r) => r.cores)),
  ram: m.ram - m.others.ram - sum(runs.map((r) => r.ram)),
});
/** What stands in the way of this command there. Null: nothing. */
function lacking(at: At, j: Job): "memory" | "cpus" | null {
  const { m, runs } = at;
  if (m.isUnknown) return null;
  if (runs.every((r) => r.isLight) && m.others.ram <= m.ram / 4 && m.others.cores <= m.cpus / 4) return null;
  const [free, want] = [freeOf(at), wantOf(j, m)];
  return want.ram > free.ram ? "memory" : want.cores > free.cores ? "cpus" : null;
}

export type Options = {
  /** How long a command of this account would have to wait before one is started, in ms. */
  after(account: string): number;
  /** How long a minute is. Shorter in tests. */
  minute?: number;
};
export function plan(places: Place[], queue: Asking[], o: Options): Plan {
  const { minute = 60 * SECOND } = o;
  const passed = PASSED * minute;
  const all = places.map((m): At => {
    const runs = m.runs.map((r) => {
      const used = usedBy(r, m, minute);
      return { ...used, until: restOf(r), isLight: isLight(r, used, m) };
    });
    return { m, runs };
  });
  const isTogether = (a: Asking, b: Asking) => a.may.some((x) => b.may.includes(x));
  const placesOf = (q: Asking) => q.may.flatMap((name) => all.filter((at) => at.m.name === name));

  /** Those that go at this moment. They are taken from `waiting`, and what they need from the machines. */
  function next(waiting: Asking[], now: number): Plan["give"] {
    const kept = new Set<At>();
    const give: Plan["give"] = [];
    for (const q of [...waiting]) {
      const may = placesOf(q);
      const open = may.filter((at) => !kept.has(at));
      const isLate = q.waited + now >= passed;
      let to = open.find((at) => lacking(at, q) === null);
      if (q.isNow || isSmall(q.needs)) to ??= may[0];
      // What somebody does there who isn't heatpipe may go on all day.
      else if (isLate && !q.starts?.length) to ??= open.find((at) => at.runs.every((r) => r.isLight));
      if (to) {
        give.push({ id: q.id, place: to.m.name });
        const isLight = q.isNow || isSmall(q.needs);
        to.runs.push({ ...wantOf(q, to.m), until: now + (q.needs.ms ?? SECOND), isLight });
        waiting.splice(waiting.indexOf(q), 1);
      } else if (isLate) for (const at of may) kept.add(at);
    }
    return give;
  }

  const waiting = queue.toSorted((a, b) => b.waited - a.waited);
  const give = next(waiting, 0);
  const left = [...waiting];
  const wait = left.map((q, i): Waits => {
    const before = left.slice(0, i).filter((x) => isTogether(x, q));
    const [at] = placesOf(q);
    return { id: q.id, nth: before.length + 1, ms: null, place: at?.m.name ?? "", lacks: "turn", needs: 0, free: 0 };
  });
  const stateOf = (w: Waits, q: Asking) => {
    const at = all.find((x) => x.m.name === w.place);
    if (!at) return;
    const lacks = lacking(at, q) ?? "turn";
    Object.assign(w, { lacks, needs: Math.round(wantOf(q, at.m).ram), free: Math.max(0, Math.round(freeOf(at).ram)) });
  };
  // What will come of it, if nobody else asks and everything takes as long as it should.
  const now = all.map((at) => [...at.runs]);
  for (let t = 0; waiting.length > 0; ) {
    const ends = all.flatMap((at) => at.runs.map((r) => r.until));
    const late = waiting.map((q) => passed - q.waited);
    const then = Math.min(...[...ends, ...late].filter((x) => x > t));
    if (then === Number.POSITIVE_INFINITY) break;
    t = then;
    for (const at of all) at.runs = at.runs.filter((r) => r.until > t);
    for (const { id, place } of next(waiting, t)) Object.assign(wait.find((w) => w.id === id)!, { ms: t, place });
  }
  for (const [i, at] of all.entries()) at.runs = now[i]!;
  for (const [i, w] of wait.entries()) stateOf(w, left[i]!);

  for (const [i, { ms }] of wait.entries()) {
    const q = left[i]!;
    const [account] = q.starts ?? [];
    if (!account || q.waited < BEFORE_MORE * minute) continue;
    if (ms === null || ms >= o.after(account)) return { give, wait, start: { account, ms } };
  }
  return { give, wait, start: null };
}
