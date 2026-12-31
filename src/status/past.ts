import {
  HERE,
  IMAGE_PRICE,
  type MinuteRow,
  MONTH,
  type Past,
  type PastImage,
  type PastMachine,
  type RunRow,
} from "../laptop/db.ts";
import type { Learned } from "./learn.ts";
import { clean } from "./sheet.ts";

// Everything the page says about the past, worked out from the record: no drawing, no clock and no database in here.

/** Days. */
export type Range = 7 | 30;
type Span = [from: number, to: number];

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The cloud bills at least this much of a machine. */
const LEAST = MINUTE;
/** What a saved image costs, spread evenly over a month. */

/** The starts of the last n days and of tomorrow, by the laptop's own calendar, the oldest first: n + 1 numbers. */
export function dayStarts(now: number, n: number): number[] {
  const today = new Date(now);
  const day = (i: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - n + 1 + i).getTime();
  return Array.from({ length: n + 1 }, (_, i) => day(i));
}

/** Core-ms: the CPU time it used, or how long it took where the machine didn't say. */
export const work = (r: RunRow): number => r.cpuMs ?? (r.endedAt === null ? 0 : Math.max(0, r.endedAt - r.at));

/** Those that ran on a machine. A heavy command that stayed on the laptop is in the record too, but it is no machine's work, and how
 * long it took there says nothing about how long it takes here. */
export const onMachines = (runs: RunRow[]): RunRow[] => runs.filter((r) => r.machine !== HERE);

/** `heatpipe shell`, which is in the record as well: that took as long as somebody looked around. */
export const isShell = (r: RunRow) => /^heatpipe shell(?: |$)/.test(r.command);

/** What makes two runs the same command. */
export const keyOf = (r: RunRow): string => `${r.project}\0${r.key ?? r.command}`;

/** A project's name, without what tells it from another of that name. */
export const projectName = (key: string): string => key.replace(/-[0-9a-f]{8}$/, "");

/** The middle one, or null without any. */
export function median(list: number[]): number | null {
  const sorted = list.toSorted((a, b) => a - b);
  const [a, b] = [sorted[Math.floor((sorted.length - 1) / 2)], sorted[Math.floor(sorted.length / 2)]];
  return a === undefined || b === undefined ? null : (a + b) / 2;
}

/** Where at least one of them was going, in order. */
function together(spans: Span[]): Span[] {
  const all: Span[] = [];
  for (const [from, to] of spans.toSorted((a, b) => a[0] - b[0])) {
    const last = all.at(-1);
    if (to <= from) continue;
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else all.push([from, to]);
  }
  return all;
}
const lengthOf = (spans: Span[]) => spans.reduce((sum, [from, to]) => sum + to - from, 0);

export type Life = PastMachine & {
  /** The oldest first. */
  runs: RunRow[];
  idleMs: number;
  /** While at least one run was going. */
  runningMs: number;
  /** Null when nobody noted when it was ready. That time counts as idle. */
  startingMs: number | null;
  dollars: number;
};
/** When it was up and ready, and when something ran on it. */
function spansOf(m: PastMachine, runs: RunRow[], now: number): { up: Span; ready: number; busy: Span[] } {
  const up: Span = [m.madeAt, Math.max(m.madeAt, m.goneAt ?? now)];
  // One that heatpipe kept count of and that was never ready has been starting all the time.
  const ready = Math.min(up[1], m.readyAt ?? (m.from === null ? m.madeAt : up[1]));
  const within = ({ at, endedAt }: RunRow): Span => [Math.max(at, ready), Math.min(endedAt ?? now, up[1])];
  return { up, ready, busy: together(runs.map(within)) };
}
/** Every machine there was, the newest first. */
export function lives(p: Past, now: number): Life[] {
  const byMachine = Map.groupBy(p.runs, (r) => r.machine);
  return p.machines
    .toSorted((a, b) => b.madeAt - a.madeAt)
    .map((m) => {
      const runs = (byMachine.get(m.name) ?? []).toSorted((a, b) => a.at - b.at);
      const { up, ready, busy } = spansOf(m, runs, now);
      const [starting, runningMs] = [ready - up[0], lengthOf(busy)];
      return {
        ...{ ...m, runs, runningMs },
        idleMs: up[1] - ready - runningMs,
        startingMs: m.readyAt === null && m.from === null ? null : starting,
        dollars: (Math.max(up[1] - up[0], LEAST) / HOUR) * m.price,
      };
    });
}

/** Tells `add` how much of a time falls between each two of `edges`. */
function share([from, to]: Span, edges: number[], add: (i: number, ms: number) => void): void {
  const step = (edges.at(-1)! - edges[0]!) / (edges.length - 1);
  // (near enough: steps differ by an hour at most, when the clocks change)
  let i = Math.max(0, Math.floor((from - edges[0]!) / step) - 1);
  for (; i < edges.length - 1 && edges[i]! < to; i++) {
    const ms = Math.min(to, edges[i + 1]!) - Math.max(from, edges[i]!);
    if (ms > 0) add(i, ms);
  }
}
/** A run's core-ms, spread evenly over the time it took. */
function shareWork(r: RunRow, edges: number[], add: (i: number, coreMs: number) => void): void {
  const all = work(r);
  const took = r.endedAt === null ? 0 : r.endedAt - r.at;
  if (all > 0 && took > 0) share([r.at, r.endedAt!], edges, (i, ms) => add(i, (all * ms) / took));
}

/** A day has this many steps of five minutes. */
export const STEPS = 288;
export type Today = {
  /** Midnight. */
  from: number;
  /** From there to now: how busy the machines' cores were at the busiest moment of each step, in percent, or -1 while none was up. */
  steps: number[];
  /** For how long at least one was up, in whole minutes. */
  upMs: number;
};
/** The day so far in one row, of all machines together. */
export function today(p: Past, now: number): Today {
  const from = new Date(now).setHours(0, 0, 0, 0);
  const step = DAY / STEPS;
  const at = (t: number) => Math.min(STEPS - 1, Math.floor((t - from) / step));
  const steps: number[] = Array(at(now) + 1).fill(-1);
  const spans = p.machines
    .filter((m) => (m.goneAt ?? now) > from && m.madeAt < now)
    .map((m): Span => [Math.max(from, m.madeAt), Math.min(now, m.goneAt ?? now)]);
  // (one that is gone at the start of a step wasn't there in it, but one that is up now is there now)
  for (const [a, b] of spans) steps.fill(0, at(a), at(b === now ? b : b - 1) + 1);

  const mine = p.minutes.filter((m) => m.at >= from && m.at <= now);
  const cores = new Map(p.machines.map((m) => [m.name, m.cpus]));
  const most = Map.groupBy(mine, (m) => m.machine);
  const has = (name: string) => cores.get(name) || Math.max(1, ...(most.get(name) ?? []).map((m) => m.most));
  for (const [minute, all] of Map.groupBy(mine, (m) => Math.floor(m.at / 60_000))) {
    const sum = (of: (m: MinuteRow) => number) => all.reduce((n, m) => n + of(m), 0);
    const load = Math.round(Math.min(1, sum((m) => m.most) / sum((m) => has(m.machine))) * 100);
    const i = Math.max(0, at(minute * 60_000));
    steps[i] = Math.max(steps[i]!, load);
  }
  return { from, steps, upMs: Math.round(lengthOf(together(spans)) / MINUTE) * MINUTE };
}

/** `running`, `idle` and `starting` of machines and `image` of what is saved in dollars, `work` in core-seconds, `starts`: machines
 * that were made. */
export type Day = {
  at: number;
  running: number;
  idle: number;
  starting: number;
  image: number;
  runs: number;
  work: number;
  starts: number;
  /** For how long machines were running, idle and starting, in ms. Two at a time count twice, as they cost twice. */
  ms: Record<"running" | "idle" | "starting", number>;
};
export function days(l: Life[], runs: RunRow[], now: number, n: Range, images: PastImage[] = []): Day[] {
  const edges = dayStarts(now, n);
  const all = edges.slice(0, n).map((at): Day => {
    const ms = { running: 0, idle: 0, starting: 0 };
    return { at, running: 0, idle: 0, starting: 0, image: 0, runs: 0, work: 0, starts: 0, ms };
  });
  const count = (at: number, what: "runs" | "starts") => share([at, at + 1], edges, (i) => void all[i]![what]++);
  for (const m of l) {
    const { up, ready, busy } = spansOf(m, m.runs, now);
    const pay = (span: Span, what: "running" | "idle" | "starting", sign = 1) =>
      share(span, edges, (i, ms) => {
        all[i]![what] += ((sign * ms) / HOUR) * m.price;
        all[i]!.ms[what] += sign * ms;
      });
    count(m.madeAt, "starts");
    pay([up[0], ready], "starting");
    pay([ready, up[1]], "idle");
    for (const b of busy) {
      pay(b, "running");
      pay(b, "idle", -1);
    }
  }
  for (const r of onMachines(runs)) {
    count(r.at, "runs");
    shareWork(r, edges, (i, coreMs) => {
      all[i]!.work += coreMs / SECOND;
    });
  }
  for (const i of images)
    share([i.madeAt, i.goneAt ?? now], edges, (k, ms) => {
      all[k]!.image += (ms / MONTH) * (i.bytes / 1e9) * IMAGE_PRICE;
    });
  // (what is taken away again leaves the last digits of a number that should be nought)
  for (const d of all) d.idle = d.idle < 1e-9 ? 0 : d.idle;
  return all;
}

/** Core-seconds, by day and by the hour the laptop's clock showed. */
export function busyHours(runs: RunRow[], now: number, n: Range, key?: string): number[][] {
  const starts = dayStarts(now, n);
  const grid = starts.slice(0, n).map(() => Array<number>(24).fill(0));
  const edges: number[] = [];
  const places: [day: number, hour: number][] = [];
  for (const [day, at] of starts.slice(0, n).entries())
    for (let h = at; h < starts[day + 1]!; h += HOUR) {
      edges.push(h);
      places.push([day, new Date(h).getHours()]);
    }
  edges.push(starts[n]!);
  for (const r of onMachines(runs))
    if (key === undefined || keyOf(r) === key)
      shareWork(r, edges, (i, coreMs) => {
        const [day, hour] = places[i]!;
        grid[day]![hour]! += coreMs / SECOND;
      });
  return grid;
}

export type Command = {
  key: string;
  /** As it was typed last. */
  text: string;
  project: string;
  /** Null if it isn't known, or isn't the same for all of them. */
  folder: string | null;
  runs: number;
  /** In ms, of those that went well. */
  typical: number | null;
  /** 0.36: a third slower in the last three days than before. Null without enough runs on both sides. */
  trend: number | null;
  failed: number;
  /** What was typical on each day. */
  daily: (number | null)[];
};
const LATELY = 3;
const ENOUGH = 5;
type Group = { command: Command; before: number | null; after: number | null; work: number };
/** Every command, the one with the most work first. */
function commands(runs: RunRow[], now: number, n: Range): Group[] {
  const edges = dayStarts(now, n);
  const groups = Map.groupBy(
    onMachines(runs).filter((r) => r.at >= edges[0]! && r.at < edges[n]! && !isShell(r)),
    keyOf,
  );
  return [...groups]
    .map(([key, all]): Group => {
      const newest = all.reduce((a, b) => (b.at >= a.at ? b : a));
      const good = all.filter((r) => r.code === 0 && r.endedAt !== null);
      const took = (list: RunRow[]) => list.map((r) => r.endedAt! - r.at);
      const byDay = Array.from({ length: n }, (): number[] => []);
      for (const r of good) share([r.at, r.at + 1], edges, (i) => void byDay[i]!.push(r.endedAt! - r.at));
      const lately = edges[n - LATELY]!;
      const [before, after] = [good.filter((r) => r.at < lately), good.filter((r) => r.at >= lately)];
      const enough = before.length >= ENOUGH && after.length >= ENOUGH;
      const [then, since] = enough ? [median(took(before)), median(took(after))] : [null, null];
      const command = {
        ...{ key, text: newest.command, project: projectName(newest.project), runs: all.length },
        // (the key has the folder in it. Without one, the same text may have run in several)
        folder: newest.key !== null || all.every((r) => r.folder === newest.folder) ? (newest.folder ?? null) : null,
        typical: median(took(good)),
        trend: then && since !== null ? since / then - 1 : null,
        failed: all.filter((r) => r.code !== null && r.code !== 0).length,
        daily: byDay.map(median),
      };
      return { command, before: then, after: since, work: all.reduce((sum, r) => sum + work(r), 0) };
    })
    .toSorted((a, b) => b.work - a.work);
}
/** The five commands with the most work. */
export const heaviest = (runs: RunRow[], now: number, n: Range): Command[] =>
  commands(runs, now, n)
    .slice(0, 5)
    .map((g) => g.command);

/** How long it takes until a machine is ready, from a saved image and from plain Ubuntu. */
export function typicalStart(p: Past): { image: number | null; plain: number | null } {
  const of = (from: "image" | "plain") =>
    median(p.machines.filter((m) => m.from === from && m.readyAt !== null).map((m) => m.readyAt! - m.madeAt));
  return { image: of("image"), plain: of("plain") };
}

/** A time as precisely as it is worth saying: "6.2 s", "27 s", "2 min 10 s", "14 min", "3 h 5 min". */
export function took(ms: number): string {
  const s = ms / SECOND;
  if (s < 9.95) return `${s.toFixed(1)} s`;
  if (Math.round(s) < 100) return `${Math.round(s)} s`;
  const [min, rest] = [Math.floor(Math.round(s) / 60), Math.round(s) % 60];
  if (min < 10) return rest === 0 ? `${min} min` : `${min} min ${rest} s`;
  return about(ms);
}
/** The same, roughly: "44 s", "3 min", "2 h 5 min". */
export function about(ms: number): string {
  const s = Math.round(ms / SECOND);
  if (s < 100) return `${Math.max(0, s)} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return min % 60 === 0 ? `${min / 60} h` : `${Math.floor(min / 60)} h ${min % 60} min`;
  return `${Math.round(min / 60 / 24)} days`;
}
const SHELL = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-[a-z]*c\s+/;
const MISE = /^mise\s+(?:exec|x)\s+(?:[^-\s]\S*\s+)*--\s+/;
const SETS = String.raw`[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s;&'"])*`;
const THEN = String.raw`\s*(?:;|&&|\n)\s*`;
/** What a script does before it comes to the point: notes, options, folders, variables. */
const BEFORE = new RegExp(
  `^(?:#[^\\n]*\\n\\s*|set\\s+[-+][^;\\n&]*${THEN}|cd\\s+[^;\\n&]+${THEN}|export\\s+${SETS}(?:\\s+${SETS})*${THEN}|${SETS}(?:${THEN}|\\s+)|time\\s+)`,
);
/** What a command is about: what a shell was given instead of the shell, without the folder, the variables and mise before it. An
 * agent's commands nearly all begin alike otherwise. */
export function gist(command: string): string {
  const typed = command.slice(0, 4000);
  let rest = typed.replace(SHELL, "");
  if (rest === typed) return typed.replace(MISE, "");
  const strip = (text: string) => text.replace(BEFORE, "").replace(MISE, "");
  for (let next = strip(rest); next !== rest; next = strip(rest)) {
    if (!next.trim()) break;
    rest = next;
  }
  return rest.trim() ? rest : typed;
}
/** A command as one short line. */
function brief(text: string, most = 40): string {
  const line = clean(gist(text));
  const letters = [...line];
  return letters.length <= most
    ? line
    : `${letters
        .slice(0, most - 1)
        .join("")
        .trimEnd()}…`;
}
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const percent = (part: number) => `${Math.round(part * 100)}%`;

/** Why a heavy command stayed on the laptop, as said of one and of several. A reason that isn't known here has no words. */
const REASONS: Record<string, [one: string, several: string]> = {
  quick: ["was short", "were short"],
  short: ["was short", "were short"],
  late: ["had no machine ready", "had no machine ready"],
  "no-machine": ["had no machine ready", "had no machine ready"],
  file: ["needed an ignored file", "needed an ignored file"],
  variable: ["set a variable that isn't listed", "set variables that aren't listed"],
  ffmpeg: ["needed the same ffmpeg", "needed the same ffmpeg"],
  input: ["was given input", "were given input"],
  font: ["used a font from the laptop", "used fonts from the laptop"],
};
const OTHER: [string, string] = ["for another reason", "for another reason"];

export type Stayed = {
  /** Of the time that heavy commands took, how much of it on a machine, from 0 to 1. */
  share: number;
  /** How many stayed on the laptop, and the three most frequent reasons. */
  stayed: number;
  reasons: [words: string, count: number][];
  /** Days on which nothing was routed, so nothing is known of them. */
  offDays: number;
};
/** Of the commands that heatpipe decided about: how much left the laptop. Null if there were none. One that somebody sent by hand
 * counts on neither side. */
export function stayed(p: Past, now: number, n: Range): Stayed | null {
  const edges = dayStarts(now, n);
  const decided = p.runs.filter((r) => r.because !== null && r.endedAt !== null && r.at >= edges[0]!);
  const time = (runs: RunRow[]) => runs.reduce((sum, r) => sum + r.endedAt! - r.at, 0);
  const all = time(decided);
  if (all <= 0) return null;
  const here = decided.filter((r) => r.machine === HERE);
  // (by the words for several: two reasons can have the same)
  const groups = Map.groupBy(here, (r) => (REASONS[r.because!] ?? OTHER)[1]);
  const reasons = [...groups].map(([several, runs]): [string, number] => {
    const [one] = REASONS[runs[0]!.because!] ?? OTHER;
    return [runs.length === 1 ? one : several, runs.length];
  });
  const offDays = edges.slice(0, n).filter((from, i) => {
    const to = Math.min(edges[i + 1]!, now);
    return offTime(p.routing, from, to) > (to - from) / 2;
  }).length;
  return {
    ...{ share: 1 - time(here) / all, stayed: here.length, offDays },
    reasons: reasons.toSorted((a, b) => b[1] - a[1]).slice(0, 3),
  };
}
/** For how long routing was switched off between these two times. */
function offTime(routing: Past["routing"], from: number, to: number): number {
  return routing.reduce((sum, { at, isOn }, i) => {
    const until = routing[i + 1]?.at ?? to;
    return isOn ? sum : sum + Math.max(0, Math.min(to, until) - Math.max(from, at));
  }, 0);
}

/** What a person would want to be told. `weight`: how much, from 0 to 1. */
export type Sentence = { lead: string; rest: string; weight: number };
/** Up to four, the weightiest first. None with too few runs to say anything. */
export function sentences(p: Past, now: number, n: Range, learned: Learned<number> | null): Sentence[] {
  const edges = dayStarts(now, n);
  const from = edges[0]!;
  if (p.runs.filter((r) => r.at >= from).length < 20) return [];
  const left = stayed(p, now, n);
  const all = lives(p, now);
  const mine = all.filter((l) => l.madeAt >= from);
  const cost = days(all, [], now, n, p.images);
  const idle = cost.reduce((sum, d) => sum + d.idle, 0);
  const paid = idle + cost.reduce((sum, d) => sum + d.running + d.starting, 0);
  const bill = paid + cost.reduce((sum, d) => sum + d.image, 0);
  const found = [
    left && whatLeft(left),
    slower(commands(p.runs, now, n)),
    paid >= 1 && idle / bill >= 0.25 ? idleTime(idle / bill, learned) : null,
    coldStarts(p, mine),
  ];
  return found
    .filter((s) => s !== null)
    .toSorted((a, b) => b.weight - a.weight)
    .slice(0, 4);
}

function whatLeft(l: Stayed): Sentence {
  const why = l.reasons.map(([words, n]) => `${n} ${words}`).join(", ");
  const off = `heatpipe was off on ${count(l.offDays, "day")}, which ${l.offDays === 1 ? "isn't" : "aren't"} counted`;
  return {
    lead: `${percent(l.share)} of the heavy work left the laptop`,
    rest: l.offDays > 0 ? off : l.stayed > 0 ? `${l.stayed} stayed: ${why}` : "",
    weight: 1.1, // (it is what heatpipe is for, so it comes first)
  };
}

function slower(groups: Group[]): Sentence | null {
  const worst = groups
    .filter((g) => g.command.trend !== null)
    .toSorted((a, b) => b.command.trend! - a.command.trend!)[0];
  if (!worst || worst.command.trend! < 0.1) return null;
  const { text, trend } = worst.command;
  return {
    lead: `${brief(text)} got ${percent(trend!)} slower`,
    rest: `typically ${took(worst.after!)} now, ${took(worst.before!)} before`,
    weight: Math.min(1, 0.6 + trend! / 2),
  };
}

/** Whether another idle time would suit better is worked out in one place, for Config, and only said here. */
function idleTime(share: number, idle: Learned<number> | null): Sentence {
  const { advice, now } = idle ?? {};
  const rest =
    advice?.is === "better"
      ? `${advice.value} min instead of ${now} would suit you better, see Config`
      : advice?.is === "fits"
        ? `an idle time of ${now} min suits you`
        : "";
  return { lead: `${percent(share)} of the bill is idle time`, rest, weight: 0.3 + 0.5 * share };
}

function coldStarts(p: Past, mine: Life[]): Sentence | null {
  const known = mine.filter((l) => l.readyAt !== null && l.startingMs !== null);
  if (known.length < 5) return null;
  const waited = known.reduce((sum, l) => sum + l.startingMs!, 0);
  const plain = known.filter((l) => l.from === "plain").length;
  const typical = typicalStart(p);
  const both = plain > 0 && typical.image !== null && typical.plain !== null;
  return {
    lead: `${count(known.length, "cold start")}, ${about(waited)} of waiting`,
    rest: both
      ? `${plain} of them from plain Ubuntu, which takes ${about(typical.plain!)} instead of ${about(typical.image!)}`
      : `typically ${about(typical.image ?? typical.plain!)}`,
    weight: 0.4,
  };
}
