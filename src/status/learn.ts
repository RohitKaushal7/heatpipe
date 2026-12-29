import { HERE, type Past, type PastMachine } from "../laptop/db.ts";
import { dayStarts, days, isShell, lives, projectName, typicalStart } from "./past.ts";

// What other settings would have come to: the last 30 days of the record are gone through again with each other value, and what
// the machines would have cost is weighed against what somebody would have waited. No drawing, no clock and no database in here.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How far back it goes. All sums are brought to as many days. */
const RANGE = 30;
/** The idle times that are tried, in minutes. */
const IDLE = [1, 2, 3, 5, 7, 10, 12, 15, 20, 30, 45, 60];
/** Under so many days nothing is suggested: a day more could say something else. */
export const ENOUGH_DAYS = 7;
/** Less than this part of the bill, or than so many dollars a month, isn't worth a change. */
const [LITTLE, FEW] = [0.05, 1];
/** How often a suggestion has to win over mixes of the days. */
const [LIKELY, SURE] = [0.8, 0.95];

/** From when nothing ran any more until a command asked for a machine again. In ms. */
export type Pause = {
  /** The start of the day it began on. */
  day: number;
  /** For how long something ran right before it. */
  busy: number;
  length: number;
  /** After so long the machine went for another reason than idle time. Infinity if it didn't. */
  until: number;
  /** Nobody has asked again yet. */
  isLast: boolean;
};
/** What a value of a setting comes to in 30 days: dollars for machines, minutes that somebody waits, and both in dollars. */
export type Option<V> = {
  value: V;
  money: number;
  waited: number;
  total: number;
  /** Cold starts. */
  starts: number;
  /** Minutes in which a machine of this size wouldn't have had enough memory. */
  over: number;
};
export type Advice<V> =
  | { is: "learning"; days: number }
  /** From here to there it comes to about the same as what is set. */
  | { is: "fits"; from: V; to: V }
  | { is: "better"; value: V; sure: "sure" | "likely" };
export type Learned<V> = { now: V; options: Option<V>[]; advice: Advice<V>; days: number };
/** With the cores of the size that is set. */
export type LearnedSize = Learned<string> & { cpus: number };
type DaySum = { money: number; waited: number; starts: number };

const dayOf = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const machinesOf = (p: Past, account: string): Map<string, PastMachine> =>
  new Map(p.machines.filter((m) => m.account === account).map((m) => [m.name, m]));
/** What a sum over the days from `first` on is multiplied by to be one for 30 days. */
const toMonth = (first: number, now: number) => RANGE / Math.min(RANGE, Math.round((dayOf(now) - first) / DAY) + 1);

/** The pauses of the last 30 days, the oldest first. A machine that is started asks as well: that is when its command came, and one
 * that nothing ever ran on is paid for all the same. */
export function pausesOf(p: Past, account: string, now: number): Pause[] {
  const machines = machinesOf(p, account);
  const asks = [
    ...[...machines.values()].map((m) => ({ from: m.madeAt, to: m.readyAt ?? m.madeAt, machine: m, isRun: false })),
    ...p.runs.flatMap((r) => {
      const machine = machines.get(r.machine);
      return machine ? [{ from: r.at, to: r.endedAt ?? now, machine, isRun: true }] : [];
    }),
  ].toSorted((a, b) => a.from - b.from);
  // What overlaps is one stretch, whichever machine it was on. `busyTo`: up to when its runs are counted.
  type Stretch = { from: number; to: number; machine: PastMachine; busy: number; busyTo: number };
  const all: Stretch[] = [];
  for (const a of asks) {
    let last = all.at(-1);
    if (!last || a.from > last.to) {
      last = { from: a.from, to: a.to, machine: a.machine, busy: 0, busyTo: a.from };
      all.push(last);
    } else if (a.to > last.to) Object.assign(last, { to: a.to, machine: a.machine });
    if (!a.isRun) continue;
    last.busy += Math.max(0, a.to - Math.max(a.from, last.busyTo));
    last.busyTo = Math.max(last.busyTo, a.to);
  }
  const since = dayStarts(now, RANGE)[0]!;
  return all
    .map(({ to, machine: { goneAt, why }, busy }, i): Pause => {
      const next = all[i + 1];
      // (one that is saved first is found switched off after that)
      const wentIdle = goneAt === null || why === "idle" || why === "off";
      return {
        ...{ day: dayOf(to), busy, length: (next?.from ?? now) - to, isLast: !next },
        until: wentIdle ? Number.POSITIVE_INFINITY : Math.max(0, goneAt - to),
      };
    })
    .filter((x) => x.day >= since);
}

/** In how many of 1,000 mixes of the days `a` comes to less than `b`, from 0 to 1. The mixes are the same each time, or what it says
 * would change while one looks. */
export function winsOf(a: number[], b: number[]): number {
  const mixes = 1000;
  let [dice, wins] = [1, 0];
  for (let i = 0; i < mixes; i++) {
    let more = 0;
    for (let k = 0; k < a.length; k++) {
      dice = (dice * 1664525 + 1013904223) % 2 ** 32;
      const day = Math.floor((dice / 2 ** 32) * a.length);
      more += a[day]! - b[day]!;
    }
    if (more < -1e-9) wins++; // (sums of the same numbers in another order differ in the last digits)
  }
  return wins / mixes;
}

/** `daily`: what a value comes to on each day, in dollars. */
function adviceOf<V>(options: Option<V>[], now: V, days: number, daily: (value: V) => number[]): Advice<V> {
  if (days < ENOUGH_DAYS) return { is: "learning", days };
  const at = options.findIndex((o) => o.value === now);
  const current = options[at]!;
  const best = options.filter((o) => o.over === 0).reduce((a, b) => (b.total < a.total ? b : a), current);
  if (current.total - best.total >= Math.max(FEW, LITTLE * current.total)) {
    const wins = winsOf(daily(best.value), daily(now));
    if (wins >= LIKELY) return { is: "better", value: best.value, sure: wins >= SURE ? "sure" : "likely" };
  }
  const isLike = (o: Option<V> | undefined) =>
    o?.over === 0 && Math.abs(o.total - current.total) <= LITTLE * current.total;
  let [from, to] = [at, at];
  while (isLike(options[from - 1])) from--;
  while (isLike(options[to + 1])) to++;
  return { is: "fits", from: options[from]!.value, to: options[to]!.value };
}

/** Puts together what each value came to on each day. `first`: the first of the days. */
function learned<V>(
  sums: Map<V, DaySum[]>,
  o: { set: V; now: number; first: number; days: number; waitingCosts: number; over?: (value: V) => number },
): Learned<V> {
  const month = toMonth(o.first, o.now);
  const options = [...sums].map(([value, list]): Option<V> => {
    const of = (what: keyof DaySum) => list.reduce((sum, d) => sum + d[what], 0) * month;
    const [money, waited] = [of("money"), of("waited")];
    const total = money + waited * o.waitingCosts;
    return { value, money, waited, total, starts: of("starts"), over: o.over?.(value) ?? 0 };
  });
  const daily = (value: V) => sums.get(value)!.map((d) => d.money + d.waited * o.waitingCosts);
  return { now: o.set, options, advice: adviceOf(options, o.set, o.days, daily), days: o.days };
}

/** What each idle time would have come to. `price`: of a machine, in dollars an hour. Null with nothing to go by. */
export function learnIdle(
  p: Past,
  o: { account: string; now: number; idleMinutes: number; price: number; waitingCosts: number },
): Learned<number> | null {
  const pauses = pausesOf(p, o.account, o.now);
  if (pauses.length === 0) return null;
  const typical = typicalStart(p);
  const start = typical.image ?? typical.plain ?? MINUTE;
  const byDay = [...Map.groupBy(pauses, (x) => x.day).values()];
  const comesTo = (minutes: number) =>
    byDay.map((list): DaySum => {
      const sum = { money: 0, waited: 0, starts: 0 };
      for (const x of list) {
        const kept = Math.min(minutes * MINUTE, x.until);
        const isCold = x.length > kept && !x.isLast;
        sum.money += ((x.busy + Math.min(x.length, kept) + (isCold ? start : 0)) / HOUR) * o.price;
        if (!isCold) continue;
        sum.waited += start / MINUTE;
        sum.starts++;
      }
      return sum;
    });
  const values = [...new Set([...IDLE, o.idleMinutes])].toSorted((a, b) => a - b);
  return learned(new Map(values.map((v) => [v, comesTo(v)])), {
    ...{ set: o.idleMinutes, now: o.now, waitingCosts: o.waitingCosts },
    ...{ first: pauses[0]!.day, days: byDay.length },
  });
}

/** `memory` in bytes, `price` in dollars an hour. */
export type SizeInfo = { slug: string; cpus: number; memory: number; price: number };
/** More than this part of its memory, and a machine is too small. */
const FULL = 0.9;
/** The minutes of the last 30 days, of machines with at least so many cores: a smaller one can't show that more would have been used. */
function minutesOf(p: Past, o: { account: string; now: number; cpus: number }) {
  const machines = machinesOf(p, o.account);
  const since = dayStarts(o.now, RANGE)[0]!;
  const minutes = p.minutes.filter((m) => m.at >= since && (machines.get(m.machine)?.cpus ?? 0) >= o.cpus);
  return { minutes, machines };
}

/** What each smaller size, and the one that is set, would have come to. A minute in which more cores were busy at some moment than a
 * size has could have been that much longer at most, so this errs towards the size there is. Null if nobody knows the size that is
 * set, or no minute was noted. */
export function learnSize(
  p: Past,
  o: { account: string; now: number; size: string; sizes: SizeInfo[]; waitingCosts: number },
): LearnedSize | null {
  const current = o.sizes.find((s) => s.slug === o.size);
  if (!current) return null;
  const { minutes, machines } = minutesOf(p, { ...o, cpus: current.cpus });
  if (minutes.length === 0) return null;
  const byDay = [...Map.groupBy(minutes, (m) => dayOf(m.at))].toSorted(([a], [b]) => a - b);
  // A machine is paid for on the day it was made, or on the first one that anything is known of.
  const upOn = new Map<number, number>();
  for (const name of new Set(minutes.map((m) => m.machine))) {
    const m = machines.get(name)!;
    const made = dayOf(m.madeAt);
    const day = (byDay.find(([at]) => at >= made) ?? byDay.at(-1)!)[0];
    upOn.set(day, (upOn.get(day) ?? 0) + (m.goneAt ?? o.now) - m.madeAt);
  }
  const comesTo = (s: SizeInfo) =>
    byDay.map(([day, list]): DaySum => {
      const longer = s === current ? 0 : list.reduce((sum, m) => sum + Math.max(0, m.most / s.cpus - 1), 0);
      return { money: (((upOn.get(day) ?? 0) + longer * MINUTE) / HOUR) * s.price, waited: longer, starts: 0 };
    });
  const sizes = o.sizes.filter((s) => s.cpus <= current.cpus).toSorted((a, b) => a.cpus - b.cpus);
  const over = (slug: string) => {
    const { memory } = sizes.find((s) => s.slug === slug)!;
    return slug === o.size ? 0 : minutes.filter((m) => m.ram > FULL * memory).length;
  };
  const got = learned(new Map(sizes.map((s) => [s.slug, comesTo(s)])), {
    ...{ set: o.size, now: o.now, waitingCosts: o.waitingCosts, over },
    ...{ first: byDay[0]![0], days: byDay.length },
  });
  return { ...got, cpus: current.cpus };
}

/** Of the minutes in which something ran, how many had all cores busy, from 0 to 1. Null without any. */
export function allBusy(p: Past, o: { account: string; now: number; cpus: number }): number | null {
  const busy = minutesOf(p, o).minutes.filter((m) => m.most >= 0.5);
  return busy.length === 0 ? null : busy.filter((m) => m.most >= 0.95 * o.cpus).length / busy.length;
}

export type Facts = {
  /** What this month comes to if it goes on like this, and when the limit is reached then, if it is. */
  month: { byEnd: number; limit: number; reachedAt: number | null };
  /** The longest run, and how long one may take. In ms. */
  longest: { ms: number; limit: number } | null;
  /** Why heavy commands stayed on the laptop though a setting could change that. */
  kept: { reason: string; project: string; runs: number }[];
};
/** What a line in a project's configuration or another program on the machine could change. */
const CHANGEABLE = ["variable", "file", "ffmpeg"];
const OFTEN = 5;
/** What can be counted and needs no replay. */
export function factsOf(
  p: Past,
  o: { account: string; now: number; spent: number; limit: number; maxRunHours: number },
): Facts {
  const machines = machinesOf(p, o.account);
  const since = dayStarts(o.now, RANGE)[0]!;
  const runs = p.runs.filter((r) => machines.has(r.machine));

  const mine = lives({ ...p, machines: [...machines.values()], runs }, o.now);
  const cost = days(mine, [], o.now, RANGE, p.images);
  const paid = cost.reduce((sum, d) => sum + d.running + d.idle + d.starting + d.image, 0);
  const first = Math.max(since, dayOf(Math.min(o.now, ...mine.map((m) => m.madeAt))));
  const aDay = (paid * toMonth(first, o.now)) / RANGE;
  const today = new Date(o.now);
  const end = new Date(today.getFullYear(), today.getMonth() + 1, 1).getTime();
  const byEnd = o.spent + (aDay * (end - o.now)) / DAY;
  const left = o.limit - o.spent;
  const reachedAt = byEnd <= o.limit ? null : left <= 0 ? o.now : o.now + (left / aDay) * DAY;

  const longest = runs.reduce(
    (most, r) => (r.endedAt === null || r.at < since || isShell(r) ? most : Math.max(most, r.endedAt - r.at)),
    0,
  );
  const stayed = p.runs.filter((r) => r.machine === HERE && r.at >= since && CHANGEABLE.includes(r.because ?? ""));
  const kept = [...Map.groupBy(stayed, (r) => `${r.project}\0${r.reason}`).values()]
    .filter((list) => list.length >= OFTEN && list[0]!.reason)
    .toSorted((a, b) => b.length - a.length)
    .slice(0, 2)
    .map((list) => ({ reason: list[0]!.reason!, project: projectName(list[0]!.project), runs: list.length }));
  return {
    month: { byEnd, limit: o.limit, reachedAt },
    longest: longest > 0 ? { ms: longest, limit: o.maxRunHours * HOUR } : null,
    kept,
  };
}
