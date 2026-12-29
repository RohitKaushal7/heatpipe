import { HERE, type MinuteRow, type Past, type RunRow } from "../laptop/db.ts";
import { GOING, type Status } from "../laptop/messages.ts";
import type { Load, RunLoad, Use } from "../shared/protocol.ts";
import { allBusy, type Facts, factsOf, type Learned, type LearnedSize, learnIdle, learnSize } from "./learn.ts";
import { needsOf } from "./needs.ts";
import {
  busyHours,
  type Command,
  type Day,
  dayStarts,
  days,
  heaviest,
  keyOf,
  type Life,
  lives,
  median,
  onMachines,
  projectName,
  type Range,
  type Sentence,
  sentences,
  stayed,
  typicalStart,
  work,
} from "./past.ts";
import type { View } from "./view.ts";

// What each screen shows, put together from what the daemon says and what the record has. No drawing in here.

export type MachineNow = {
  name: string;
  /** What tells it from the others: the last letters of a name of heatpipe's, or the person's own name for it. */
  short: string;
  /** Its size, as the cloud calls it. */
  kind: string;
  /** Someone made it themselves. heatpipe never deletes it. */
  own: boolean;
  state: "starting" | "up" | "idle" | "building" | "saving" | "leaving" | "away";
  madeAt: number | null;
  /** How long such a start usually takes. */
  about: number | null;
  goesAt: number | null;
  /** 0 where nobody knows. */
  cpus: number;
  memory: number | null;
  load: Load | null;
};
export type RunNow = {
  id: string;
  command: string;
  project: string;
  machine: string;
  /** held: it failed, and its folder is still there for a look. */
  state: "waits" | "runs" | "held" | "over";
  /** `way`: it has its machine, and is being sent there. */
  waitsFor?: "machine" | "base" | "way";
  /** When it began, or began to wait. */
  at: number;
  endedAt: number | null;
  code: number | null;
  cpuMs: number | null;
  ram: number | null;
  load: RunLoad | null;
  /** A heavy command that stayed on the laptop: why, in words. */
  stayed: string | null;
};
export type NowView = {
  needs: string[];
  /** Why the daemon gave no answer when it was asked last. */
  trouble: string | null;
  /** The one that is up longest first, the person's own last. */
  machines: MachineNow[];
  /** What runs or waits, the oldest first, then what is over, the newest first. */
  runs: RunNow[];
  degrees: number | null;
  /** Core-ms, on machines. */
  workThisMonth: number;
  /** How much of the heavy work of 30 days left the laptop, from 0 to 1. Null: heatpipe didn't decide about any. */
  share: number | null;
  /** Heavy commands were switched to stay on the laptop. */
  isOff: boolean;
  /** When the daemon said this. 0: it hasn't said anything yet. */
  heardAt: number;
  /** It is asked every second, not twice a minute. */
  live: boolean;
};

export const monthStart = (now: number): number => {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), 1).getTime();
};
/** "host:mine:box" is a machine somebody made: its account, and the name SSH knows. */
const ownName = (name: string) => name.split(":").slice(2).join(":") || name;
export const shortName = (name: string): string =>
  name.startsWith("host:") ? ownName(name) : name.replace(/^heatpipe-/, "");

/** The last that ended: more than any screen has lines. */
const OVER = 80;
/** A machine that was asked for and isn't in the record yet. */
const NEW = "new";

export function nowView(
  s: Status | null,
  p: Past,
  heardAt: number,
  degrees: number | null,
  trouble: string | null = null,
): NowView {
  const typical = typicalStart(p);
  const recorded = new Map(p.machines.map((m) => [m.name, m]));
  const uses = new Map<string, Use["runs"]>();
  const about = (name: string) => {
    const from = recorded.get(name)?.from ?? "image";
    return from === "plain" ? typical.plain : typical.image;
  };
  const machines: MachineNow[] = [];
  const ofAccount = new Map<string, string>();

  for (const a of s?.accounts ?? []) {
    if ("error" in a) continue;
    for (const m of a.machines) {
      const { name, size, madeAt, goesAt, cpus, memory, load, runs, silentFor } = m;
      const state = {
        ...{ starting: "starting", saving: "saving", maybe: "leaving" },
        up: silentFor ? "away" : m.why === "idle" ? "idle" : m.why === "building a base" ? "building" : "up",
        [GOING]: "leaving",
      }[m.why === GOING ? GOING : m.state] as MachineNow["state"] | undefined;
      machines.push({
        ...{ name, short: shortName(name), kind: size, own: false, state: state ?? "up", madeAt, about: about(name) },
        ...{ goesAt, cpus: cpus ?? load?.cores.length ?? 0, memory: memory ?? load?.ramOf ?? null },
        load: silentFor ? null : (load ?? null),
      });
      if (runs && !silentFor) uses.set(name, runs);
      if (m.state === "starting") ofAccount.set(a.account, name);
    }
  }
  if (!s)
    for (const { name, size, madeAt, readyAt, goneAt, from, cpus, memory } of p.machines)
      if (goneAt === null)
        machines.push({
          ...{ name, short: shortName(name), kind: size, own: false, madeAt },
          state: readyAt || from === null ? "up" : "starting", // (from null: made before heatpipe noted either)
          ...{ about: about(name), goesAt: null, cpus: cpus ?? 0, memory, load: null },
        });
  for (const h of s?.hands ?? []) {
    const load = (h.up && h.use?.load) || null;
    machines.push({
      ...{ name: h.name, short: shortName(h.name), kind: "your own", own: true, state: h.up ? "up" : "away" },
      ...{ madeAt: null, about: null, goesAt: null, cpus: load?.cores.length ?? 0, memory: load?.ramOf ?? null, load },
    });
    if (h.up && h.use) uses.set(h.name, h.use.runs);
  }

  const runOf = (r: RunRow, state: RunNow["state"]): RunNow => ({
    ...{ id: r.id, command: r.command, project: projectName(r.project), machine: r.machine, state },
    ...{ at: r.at, endedAt: r.endedAt, code: r.code, cpuMs: r.cpuMs, ram: r.ram },
    stayed: r.machine === HERE ? (r.reason ?? "") : null,
    load: (state === "runs" && uses.get(r.machine)?.find((u) => u.id === r.id)?.load) || null,
  });
  const seen = new Map<string, number>();
  const waiting = (s?.waiting ?? []).map((w): RunNow => {
    const text = `${w.project} ${w.command}`;
    const n = seen.get(text) ?? 0;
    seen.set(text, n + 1);
    const machine = w.machine ?? ofAccount.get(w.account) ?? NEW;
    const isUp = w.machine !== null && machines.some((m) => m.name === w.machine && m.state !== "starting");
    return {
      ...{ id: `waits ${n} ${text}`, command: w.command, project: projectName(w.project), machine, state: "waits" },
      ...{ waitsFor: w.why === "machine" && isUp ? "way" : w.why, at: heardAt - w.for },
      ...{ endedAt: null, code: null, cpuMs: null, ram: null, load: null, stayed: null },
    };
  });
  const first = waiting.filter((w) => w.machine === NEW).toSorted((a, b) => a.at - b.at)[0];
  if (first)
    machines.push({
      ...{ name: NEW, short: "a new machine", kind: "", own: false, state: "starting", madeAt: first.at },
      ...{ about: typical.image ?? typical.plain, goesAt: null, cpus: 0, memory: null, load: null },
    });

  // One that the daemon doesn't speak of, but where something runs all the same.
  for (const { machine } of s?.running ?? [])
    if (!machines.some((m) => m.name === machine))
      machines.push({
        ...{ name: machine, short: shortName(machine), kind: "", own: machine.startsWith("host:"), state: "away" },
        ...{ madeAt: null, about: null, goesAt: null, cpus: 0, memory: null, load: null },
      });

  const running = (s?.running ?? p.runs.filter((r) => r.endedAt === null)).toSorted((a, b) => a.at - b.at);
  const held = new Set((s?.kept ?? []).map((k) => k.id));
  const over = p.runs.filter((r) => r.endedAt !== null).toSorted((a, b) => b.endedAt! - a.endedAt!);
  const from = monthStart(heardAt || Date.now());
  return {
    needs: s ? needsOf(s) : [],
    trouble,
    machines: machines.toSorted((a, b) => Number(a.own) - Number(b.own) || (a.madeAt ?? 0) - (b.madeAt ?? 0)),
    runs: [
      ...running.map((r) => runOf(r, "runs")),
      ...waiting,
      ...over.slice(0, OVER).map((r) => runOf(r, held.has(r.id) ? "held" : "over")),
    ],
    share: stayed(p, heardAt || Date.now(), 30)?.share ?? null,
    isOff: p.routing.at(-1)?.isOn === false,
    workThisMonth: onMachines(over).reduce((sum, r) => sum + (r.at >= from ? work(r) : 0), 0),
    ...{ degrees, heardAt, live: s?.live === true },
  };
}

export type MachineRow = Life & {
  short: string;
  /** It is there now. */
  live: boolean;
  own: boolean;
  /** Something runs on it now. */
  busy: boolean;
  /** It is about to go, or may not even be there: that, in the daemon's words. */
  leaving: string | null;
  /** The oldest first. */
  minutes: MinuteRow[];
};
export type MachinesView = {
  /** The one that is up longest first, the person's own last. */
  up: MachineRow[];
  /** The newest first. */
  gone: MachineRow[];
  /** Cold starts of the last 30 days, in ms. */
  starts: { ms: number; from: "image" | "plain" | null }[];
  accounts: {
    name: string;
    image: { madeAt: number; bytes: number } | null;
    watcher: "on" | "off" | "broken";
  }[];
};
export function machinesView(s: Status | null, p: Past, now: number): MachinesView {
  const minutes = Map.groupBy(p.minutes, (m) => m.machine);
  const running = new Set((s?.running ?? p.runs.filter((r) => r.endedAt === null)).map((r) => r.machine));
  const said = (s?.accounts ?? []).flatMap((a) => ("error" in a ? [] : a.machines));
  const going = new Map(said.filter((m) => m.state === "maybe" || m.why === GOING).map((m) => [m.name, m.why]));
  const all = lives(p, now).map((l): MachineRow => {
    const { name, goneAt } = l;
    const [live, leaving] = [goneAt === null, goneAt === null ? (going.get(name) ?? null) : null];
    const more = { short: shortName(name), live, own: false, busy: running.has(name), leaving };
    return { ...l, ...more, minutes: minutes.get(name) ?? [] };
  });
  const own = (s?.hands ?? []).map((h): MachineRow => {
    const its = minutes.get(h.name) ?? [];
    const runs = p.runs.filter((r) => r.machine === h.name);
    const cpus = h.use?.load?.cores.length ?? (Math.ceil(Math.max(0, ...its.map((m) => m.most))) || null);
    return {
      ...{ name: h.name, account: h.name.split(":")[1] ?? "", size: "yours", price: 0, dollars: 0 },
      ...{ madeAt: Math.min(now, its[0]?.at ?? now, runs[0]?.at ?? now), readyAt: null, goneAt: null, why: null },
      ...{ from: null, cpus, memory: h.use?.load?.ramOf ?? null, runs, minutes: its },
      ...{ idleMs: 0, runningMs: 0, startingMs: null },
      ...{ short: shortName(h.name), live: true, own: true, busy: running.has(h.name), leaving: null },
    };
  });
  const from = dayStarts(now, 30)[0]!;
  return {
    up: [...all.filter((l) => l.live).toReversed(), ...own],
    gone: all.filter((l) => !l.live),
    starts: all
      .filter((l) => l.madeAt >= from && l.readyAt !== null)
      .map((l) => ({ ms: l.readyAt! - l.madeAt, from: l.from })),
    accounts: (s?.accounts ?? []).flatMap((a) => {
      if ("error" in a) return [];
      const watcher = a.watcher ? (a.watcher.ok === false ? "broken" : "on") : "off";
      return [{ name: a.account, image: a.image, watcher }];
    }),
  };
}

export type HistoryView = {
  range: Range;
  /** The oldest first. In dollars, and core-seconds. */
  days: Day[];
  /** When the record begins, as the start of that day. Null: there is nothing in it. */
  since: number | null;
  /** Core-seconds by day and hour, of the chosen command or of all. */
  hours: number[][];
  /** The hour the page's days begin with. */
  firstHour: number;
  /** The heaviest first; runs, typical time and failures are the chosen day's. */
  commands: Command[];
  /** Of the chosen day, or of all of them. `work` in core-ms, the rest in dollars. */
  sum: Omit<Day, "at">;
  sentences: Sentence[];
};
export function historyView(
  p: Past,
  v: Pick<View, "range" | "day" | "command">,
  idle: Learned<number> | null,
  now: number,
): HistoryView {
  const { range } = v;
  const edges = dayStarts(now, range);
  const from = edges[0]!;
  const all = days(lives(p, now), p.runs, now, range, p.images);
  const chosen = all.findIndex((d) => d.at === v.day);
  const some = chosen < 0 ? all : [all[chosen]!];
  const add = (pick: (d: Day) => number) => some.reduce((sum, d) => sum + pick(d), 0);
  const runs = onMachines(p.runs).filter((r) => r.at >= from);
  const ofDay = chosen < 0 ? null : Map.groupBy(runs.filter((r) => r.at >= edges[chosen]! && r.at < edges[chosen + 1]!), keyOf); // biome-ignore format: a line
  const begins = [...p.runs.slice(0, 1).map((r) => r.at), ...p.machines.slice(0, 1).map((m) => m.madeAt)];
  const first = begins.length > 0 ? new Date(Math.min(...begins)).setHours(0, 0, 0, 0) : null;
  const earliest = runs.reduce((hour, r) => Math.min(hour, new Date(r.at).getHours()), 23);
  return {
    ...{ range, days: all, since: first },
    hours: busyHours(p.runs, now, range, v.command ?? undefined),
    firstHour: runs.length > 0 ? Math.floor(earliest / 4) * 4 : 8,
    commands: heaviest(p.runs, now, range).map((c) => {
      if (!ofDay) return c;
      const its = ofDay.get(c.key) ?? [];
      const good = its.filter((r) => r.code === 0 && r.endedAt !== null);
      const failed = its.filter((r) => r.code !== null && r.code !== 0).length;
      return { ...c, runs: its.length, typical: median(good.map((r) => r.endedAt! - r.at)), failed };
    }),
    sum: {
      ...{ runs: add((d) => d.runs), work: add((d) => d.work) * 1000, starts: add((d) => d.starts) },
      ...{ running: add((d) => d.running), idle: add((d) => d.idle), starting: add((d) => d.starting) },
      image: add((d) => d.image),
    },
    sentences: sentences(p, now, range, idle),
  };
}

export type SettingsView = {
  /** The daemon has said what is set. */
  isHeard: boolean;
  /** Of those that can be asked, the one that is used most. Null: there is none. */
  account: string | null;
  /** Why another one can't be asked. */
  trouble: string | null;
  isOneOfSeveral: boolean;
  /** Of a minute, in dollars. */
  waitingCosts: number;
  idleMinutes: number;
  size: string | null;
  maxRunHours: number | null;
  idle: Learned<number> | null;
  sizes: LearnedSize | null;
  /** In how many of the minutes in which something ran all cores were busy, from 0 to 1. */
  allBusy: number | null;
  facts: Facts | null;
};
export function settingsView(s: Status | null, p: Past, waitingCosts: number, now: number): SettingsView {
  const all = (s?.accounts ?? []).flatMap((a) => ("error" in a ? [] : [a]));
  const accountOf = new Map(p.machines.map((m) => [m.name, m.account]));
  const runs = Map.groupBy(p.runs, (r) => accountOf.get(r.machine) ?? "");
  const its = (name: string) => runs.get(name)?.length ?? 0;
  const a = all.toSorted((x, y) => its(y.account) - its(x.account))[0];
  const broken = (s?.accounts ?? []).flatMap((x) => ("error" in x ? [`${x.account}: ${x.error}`] : []))[0];
  const { idleMinutes = 10, maxRunHours = null, sizes = [] } = a ?? {};
  const view = {
    ...{ isHeard: s !== null, account: a?.account ?? null, trouble: broken ?? null },
    ...{ isOneOfSeveral: (s?.accounts.length ?? 0) > 1, waitingCosts, idleMinutes, maxRunHours },
  };
  if (!a) return { ...view, size: null, idle: null, sizes: null, allBusy: null, facts: null };
  const newest = p.machines.findLast((m) => m.account === a.account);
  const size = a.size ?? newest?.size ?? null;
  const of = { account: a.account, now, waitingCosts };
  const price = sizes.find((x) => x.slug === size)?.price ?? newest?.price ?? 0;
  const learnedSize = size === null ? null : learnSize(p, { ...of, size, sizes });
  return {
    ...{ ...view, size, sizes: learnedSize },
    idle: learnIdle(p, { ...of, idleMinutes, price, maxRunHours: maxRunHours ?? undefined }),
    allBusy: learnedSize && allBusy(p, { ...of, cpus: learnedSize.cpus }),
    facts: factsOf(p, { ...of, spent: a.spent, limit: a.limit, maxRunHours: maxRunHours ?? 0 }),
  };
}
