import { availableParallelism } from "node:os";
import { type Account, isCloud, type Listed } from "../laptop/config.ts";
import { HERE, type MinuteRow, type Past, type RunRow } from "../laptop/db.ts";
import { GOING, type Status, type Waiting } from "../laptop/messages.ts";
import type { Load, RunLoad, Use } from "../shared/protocol.ts";
import type { From } from "./folder.ts";
import {
  allBusy,
  type Facts,
  factsOf,
  type Learned,
  type LearnedSize,
  learnIdle,
  learnSize,
  stayedFor,
} from "./learn.ts";
import { needsOf, watcherTrouble } from "./needs.ts";
import {
  busyHours,
  type Command,
  type Day,
  dayStarts,
  days,
  heaviest,
  isShell,
  keyOf,
  type Life,
  lives,
  median,
  onMachines,
  projectName,
  type Range,
  type Sentence,
  sentences,
  typicalStart,
  work,
} from "./past.ts";
import type { Setup } from "./setup.ts";
import type { View } from "./view.ts";

// What each screen shows, put together from what the daemon says and what the record has. No drawing in here.

export type MachineNow = {
  name: string;
  /** What tells it from the others: the last letters of a name of heatpipe's, or the person's own name for it. */
  short: string;
  /** The account it is in, by its name in the configuration. Null: nobody knows. */
  account: string | null;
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
  waitsFor?: "machine" | "base" | "way" | "room";
  /** It waits for room on its machine, and this is how it stands in the queue. */
  room?: NonNullable<Waiting["room"]>;
  /** When it began, or began to wait. */
  at: number;
  endedAt: number | null;
  code: number | null;
  cpuMs: number | null;
  ram: number | null;
  load: RunLoad | null;
  /** How many CPUs it may use, if fewer than there are. */
  cpus: number | null;
  /** A heavy command that stayed on the laptop: why, in words. */
  stayed: string | null;
} & From;
export type NowView = {
  needs: string[];
  /** Why the daemon gave no answer when it was asked last. */
  trouble: string | null;
  /** The one that is up longest first, the person's own last. */
  machines: MachineNow[];
  /** There are several cloud accounts, so a machine says which it is in. */
  several: boolean;
  /** What runs or waits, the oldest first, then what is over, the newest first. */
  runs: RunNow[];
  degrees: number | null;
  /** What the laptop was spared, in core-ms: the work on machines. */
  spared: { today: number; month: number };
  /** The laptop's own. */
  cores: number;
  /** Heavy commands were switched to stay on the laptop. */
  isOff: boolean;
  /** When the daemon said this. 0: it hasn't said anything yet. */
  heardAt: number;
  /** It is asked every second, not twice a minute. */
  live: boolean;
};

/** The person's own don't count: each is told by its name. Nor does what can't be asked, which may be a mistake in config.toml. */
const isSeveral = (s: Status | null, p: Past): boolean =>
  new Set([...(s?.accounts ?? []).filter((a) => !("error" in a)), ...p.machines].map((x) => x.account)).size > 1;

export const monthStart = (now: number): number => {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), 1).getTime();
};
/** "host:mine:box" is a machine somebody made: its account, and the name SSH knows. */
const ownName = (name: string) => name.split(":").slice(2).join(":") || name;
const ownAccount = (name: string) => (name.startsWith("host:") && name.split(":")[1]) || null;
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
  cores = availableParallelism(),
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
      const { name, madeAt, goesAt, cpus, memory, load, runs, silentFor } = m;
      const size = m.extra ? `${m.size}, extra` : m.size;
      const state = {
        ...{ starting: "starting", saving: "saving", maybe: "leaving" },
        up: silentFor ? "away" : m.why === "idle" ? "idle" : m.why === "building a base" ? "building" : "up",
        [GOING]: "leaving",
      }[m.why === GOING ? GOING : m.state] as MachineNow["state"] | undefined;
      machines.push({
        ...{ name, short: shortName(name), kind: size, own: false, state: state ?? "up", madeAt, about: about(name) },
        ...{ account: a.account, goesAt, cpus: cpus ?? load?.cores.length ?? 0, memory: memory ?? load?.ramOf ?? null },
        load: silentFor ? null : (load ?? null),
      });
      if (runs && !silentFor) uses.set(name, runs);
      if (m.state === "starting") ofAccount.set(a.account, name);
    }
  }
  if (!s)
    for (const { name, account, size, madeAt, readyAt, goneAt, from, cpus, memory } of p.machines)
      if (goneAt === null)
        machines.push({
          ...{ name, short: shortName(name), account, kind: size, own: false, madeAt },
          state: readyAt || from === null ? "up" : "starting", // (from null: made before heatpipe noted either)
          ...{ about: about(name), goesAt: null, cpus: cpus ?? 0, memory, load: null },
        });
  for (const h of s?.hands ?? []) {
    const load = (h.up && h.use?.load) || null;
    machines.push({
      ...{ name: h.name, short: shortName(h.name), kind: "your own", own: true, state: h.up ? "up" : "away" },
      ...{ madeAt: null, about: null, goesAt: null, cpus: load?.cores.length ?? 0, memory: load?.ramOf ?? null, load },
      account: ownAccount(h.name),
    });
    if (h.up && h.use) uses.set(h.name, h.use.runs);
  }

  const runOf = (r: RunRow, state: RunNow["state"]): RunNow => ({
    ...{ id: r.id, command: r.command, project: projectName(r.project), machine: r.machine, state },
    ...{ at: r.at, endedAt: r.endedAt, code: r.code, cpuMs: r.cpuMs, ram: r.ram, cpus: r.cpus ?? null },
    ...{ root: r.root, folder: r.folder, branch: r.branch },
    stayed: r.machine === HERE ? (r.reason ?? "") : null,
    load: (state === "runs" && uses.get(r.machine)?.find((u) => u.id === r.id)?.load) || null,
  });
  const seen = new Map<string, number>();
  const waiting = (s?.waiting ?? []).map((w): RunNow => {
    const text = `${w.project} ${w.root ?? ""} ${w.folder ?? ""} ${w.command}`;
    const n = seen.get(text) ?? 0;
    seen.set(text, n + 1);
    const machine = w.machine ?? ofAccount.get(w.account) ?? NEW;
    const isUp = w.machine !== null && machines.some((m) => m.name === w.machine && m.state !== "starting");
    return {
      ...{ id: `waits ${n} ${text}`, command: w.command, project: projectName(w.project), machine, state: "waits" },
      ...{ waitsFor: w.room ? "room" : w.why === "machine" && isUp ? "way" : w.why, at: heardAt - w.for },
      ...(w.room ? { room: w.room } : {}),
      ...{ endedAt: null, code: null, cpuMs: null, ram: null, load: null, stayed: null },
      ...{ cpus: w.cpus ?? null, root: w.root, folder: w.folder, branch: w.branch },
    };
  });
  const first = waiting.filter((w) => w.machine === NEW).toSorted((a, b) => a.at - b.at)[0];
  if (first)
    machines.push({
      ...{ name: NEW, short: "a new machine", kind: "", own: false, state: "starting", madeAt: first.at },
      ...{ about: typical.image ?? typical.plain, goesAt: null, cpus: 0, memory: null, load: null },
      account: s?.waiting?.find((_, i) => waiting[i] === first)?.account ?? null,
    });

  // One that the daemon doesn't speak of, but where something runs all the same.
  for (const { machine } of s?.running ?? [])
    if (!machines.some((m) => m.name === machine))
      machines.push({
        ...{ name: machine, short: shortName(machine), kind: "", own: machine.startsWith("host:"), state: "away" },
        ...{ madeAt: null, about: null, goesAt: null, cpus: 0, memory: null, load: null },
        account: recorded.get(machine)?.account ?? ownAccount(machine),
      });

  const running = (s?.running ?? p.runs.filter((r) => r.endedAt === null)).toSorted((a, b) => a.at - b.at);
  const held = new Set((s?.kept ?? []).map((k) => k.id));
  const over = p.runs.filter((r) => r.endedAt !== null).toSorted((a, b) => b.endedAt! - a.endedAt!);
  const at = heardAt || Date.now();
  const sparedSince = (from: number) => onMachines(over).reduce((sum, r) => sum + (r.at >= from ? work(r) : 0), 0);
  return {
    needs: s ? needsOf(s) : [],
    trouble,
    several: isSeveral(s, p),
    machines: machines.toSorted((a, b) => Number(a.own) - Number(b.own) || (a.madeAt ?? 0) - (b.madeAt ?? 0)),
    runs: [
      ...running.map((r) => runOf(r, "runs")),
      ...waiting.toSorted((a, b) => (a.room?.nth ?? 0) - (b.room?.nth ?? 0)),
      ...over.slice(0, OVER).map((r) => runOf(r, held.has(r.id) ? "held" : "over")),
    ],
    isOff: p.routing.at(-1)?.isOn === false,
    spared: { today: sparedSince(dayStarts(at, 1)[0]!), month: sparedSince(monthStart(at)) },
    ...{ cores, degrees, heardAt, live: s?.live === true },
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
  /** There are several cloud accounts, so a machine says which it is in. */
  several: boolean;
  /** Cold starts of the last 30 days, in ms. */
  starts: { ms: number; from: "image" | "plain" | null }[];
  accounts: {
    name: string;
    /** The saved images that are kept, the newest and perhaps one to fall back on: all of them cost money. `madeAt`: the newest. */
    images: { count: number; bytes: number; madeAt: number } | null;
    /** Null: the daemon hasn't said yet. */
    watcher: "on" | "off" | "broken" | "not needed" | null;
  }[];
};
function keptImages(p: Past, account: string): MachinesView["accounts"][number]["images"] {
  const its = p.images.filter((i) => i.goneAt === null && i.account === account);
  if (its.length === 0) return null;
  const bytes = its.reduce((sum, i) => sum + i.bytes, 0);
  return { count: its.length, bytes, madeAt: Math.max(...its.map((i) => i.madeAt)) };
}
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
      ...{ name: h.name, account: ownAccount(h.name) ?? "", size: "yours", price: 0, dollars: 0 },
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
    several: isSeveral(s, p),
    starts: all
      .filter((l) => l.madeAt >= from && l.readyAt !== null)
      .map((l) => ({ ms: l.readyAt! - l.madeAt, from: l.from })),
    // (before the daemon has said anything, those that had a machine: so nothing moves when it does)
    accounts: s
      ? s.accounts.flatMap((a) => {
          if ("error" in a) return [];
          const without = a.stopsItself ? "not needed" : "off";
          const watcher = a.watcher ? (a.watcher.ok === false ? "broken" : "on") : without;
          return [{ name: a.account, images: keptImages(p, a.account), watcher }];
        })
      : [...new Set(p.machines.map((m) => m.account))].map((name) => ({ name, images: keptImages(p, name), watcher: null })), // biome-ignore format: a line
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
  /** The laptop's own. */
  cores: number;
  sentences: Sentence[];
};
export function historyView(
  p: Past,
  v: Pick<View, "range" | "day" | "command">,
  idle: Learned<number> | null,
  now: number,
  cores = availableParallelism(),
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
      ms: {
        running: add((d) => d.ms.running),
        idle: add((d) => d.ms.idle),
        starting: add((d) => d.ms.starting),
      },
    },
    cores,
    sentences: sentences(p, now, range, idle),
  };
}

/** What the record says of an account's settings. */
export type Suits = {
  idleMinutes: number;
  size: string | null;
  maxRunHours: number | null;
  idle: Learned<number> | null;
  sizes: LearnedSize | null;
  /** In how many of the minutes in which something ran all cores were busy, from 0 to 1. */
  allBusy: number | null;
  facts: Facts;
};
/** Of each cloud account, by its name. `most`: the one that is used most. */
export type Suiting = { of: Map<string, Suits>; most: string | null };
type Heard = Exclude<Status["accounts"][number], { error: string }>;
const heardOf = (s: Status | null): Heard[] => (s?.accounts ?? []).flatMap((a) => ("error" in a ? [] : [a]));

export function suitsOf(s: Status | null, p: Past, waitingCosts: number, now: number): Suiting {
  const accountOf = new Map(p.machines.map((m) => [m.name, m.account]));
  const runs = Map.groupBy(p.runs, (r) => accountOf.get(r.machine) ?? "");
  const its = (a: Heard) => runs.get(a.account)?.length ?? 0;
  const all = heardOf(s);
  const of = all.map((a): [string, Suits] => {
    const { idleMinutes = 10, maxRunHours = null, sizes = [] } = a;
    const newest = p.machines.findLast((m) => m.account === a.account);
    const size = a.size ?? newest?.size ?? null;
    const about = { account: a.account, now, waitingCosts };
    const price = sizes.find((x) => x.slug === size)?.price ?? newest?.price ?? 0;
    const learned = size === null ? null : learnSize(p, { ...about, size, sizes });
    return [
      a.account,
      {
        ...{ idleMinutes, size, maxRunHours, sizes: learned },
        idle: learnIdle(p, { ...about, idleMinutes, price, maxRunHours: maxRunHours ?? undefined }),
        allBusy: learned && allBusy(p, { ...about, cpus: learned.cpus }),
        facts: factsOf(p, { ...about, spent: a.spent, limit: a.limit, maxRunHours: maxRunHours ?? 0 }),
      },
    ];
  });
  return { of: new Map(of), most: all.toSorted((x, y) => its(y) - its(x))[0]?.account ?? null };
}

/** How often a rule's commands ran in one place, and how long one takes that goes well. */
export type Side = { runs: number; typical: number | null };
/** `runs` are those on machines, `here` those on the laptop. */
export type ProjectUse = { runs: number; failed: number; here: number; rules: Map<string, { away: Side; here: Side }> };
/** What came of what is set, as the record has it. */
export type Used = {
  /** By the projects' keys, over 30 days. The ones that ran most come first. */
  projects: Map<string, ProjectUse>;
  /** By the accounts' names: this month's machines, and for how long they were up together, in ms. */
  accounts: Map<string, { machines: number; up: number }>;
  stayed: ReturnType<typeof stayedFor>;
};
export function usedOf(p: Past, now: number): Used {
  const since = dayStarts(now, 30)[0]!;
  const runs = p.runs.filter((r) => r.at >= since && !isShell(r));
  const side = (list: RunRow[]): Side => ({
    runs: list.length,
    typical: median(list.filter((r) => r.code === 0 && r.endedAt !== null).map((r) => r.endedAt! - r.at)),
  });
  const projects = [...Map.groupBy(runs, (r) => r.project)].map(([key, list]): [string, ProjectUse] => {
    const away = onMachines(list);
    const rules = Map.groupBy(
      list.filter((r) => r.rule !== null),
      (r) => r.rule!,
    );
    return [
      key,
      {
        ...{
          runs: away.length,
          here: list.length - away.length,
          failed: away.filter((r) => r.code !== null && r.code !== 0).length,
        },
        rules: new Map(
          [...rules].map(([rule, its]) => {
            const [there, here] = [onMachines(its), its.filter((r) => r.machine === HERE)];
            return [rule, { away: side(there), here: side(here) }];
          }),
        ),
      },
    ];
  });
  const month = monthStart(now);
  const machines = p.machines.filter((m) => (m.goneAt ?? now) > month);
  return {
    projects: new Map(projects.toSorted(([, a], [, b]) => b.runs - a.runs)),
    accounts: new Map(
      [...Map.groupBy(machines, (m) => m.account)].map(([name, list]) => {
        const up = list.reduce((sum, m) => sum + (m.goneAt ?? now) - Math.max(month, m.madeAt), 0);
        return [name, { machines: list.length, up }];
      }),
    ),
    stayed: stayedFor(p, now),
  };
}

export type AccountView = {
  id: string;
  name: string;
  /** As config.toml has it. */
  written: Account | null;
  /** It isn't in config.toml any more. (If that can't be read nobody knows.) */
  isGone: boolean;
  /** What the daemon says of a cloud account. Null: nothing yet, or that it can't be asked, and then `trouble` says why. */
  heard: Heard | null;
  trouble: string[];
  suits: Suits | null;
  hasSuggestion: boolean;
  /** One's own machine, if there is a connection or was one. Undefined: the daemon hasn't said yet. */
  own: Status["hands"][number] | null | undefined;
  /** The projects that may use it, and what they go to when it is away. */
  projects: string[];
  next: string[];
  /** What was allowed one at a time. */
  allowed: string[];
  /** Whose bases are there: in the saved image, or on one's own machine. */
  holds: string[];
  month: { machines: number; up: number };
  /** The file its token is in, if it isn't in the keychain. */
  tokenFile: string | null;
};
export type ProjectView = Listed & {
  id: string;
  use: ProjectUse | null;
  /** Where its base is, going by the accounts it may use: in a saved image, which was made then, or on one's own machine. */
  preparedIn: { image: number } | { machine: string } | null;
  /** Why its base couldn't be built. */
  broken: string | null;
  needsYou: boolean;
};
export type ConfigView = {
  accounts: AccountView[];
  projects: ProjectView[];
  /** Projects that ran without a configuration of their own, as far as is known. */
  others: string[];
  setup: Setup;
  stayed: Used["stayed"];
  /** The one that is shown when nothing is chosen. */
  first: string;
};
export const LAPTOP = "laptop";
export function configView(s: Status | null, setup: Setup, suiting: Suiting, used: Used): ConfigView {
  const written = setup.accounts ?? [];
  // Those that aren't in config.toml any more are still looked after while something of theirs is there. (What the daemon says of
  // config.toml itself is said of the laptop.)
  const left = (s?.accounts ?? []).map((a) => a.account).filter((n) => !written.some((a) => a.name === n));
  const names = [...written.map((a) => a.name), ...left.filter((n) => n !== "config.toml")];
  const isBetter = (l: Learned<unknown> | null | undefined) => l?.advice.is === "better";
  const accounts = names.map((name): AccountView => {
    const its = written.find((a) => a.name === name) ?? null;
    const said = s?.accounts.find((a) => a.account === name);
    const heard = said && !("error" in said) ? said : null;
    const isIts = (h: Status["hands"][number]) => its && !isCloud(its) && h.name === `host:${name}:${its.host}`;
    const own = s ? (s.hands.find(isIts) ?? null) : undefined;
    const suits = suiting.of.get(name) ?? null;
    const projects = setup.projects.filter((p) => p.accounts.includes(name));
    const holds = own ? Object.keys(own.use?.holds.bases ?? {}) : (setup.images[name]?.bases ?? []);
    const watcher = heard && watcherTrouble(heard);
    return {
      ...{ id: `account:${name}`, name, written: its, isGone: !its && setup.accounts !== null, heard, suits, own },
      trouble: said && "error" in said ? [said.error] : [...(heard?.needsYou ?? []), ...(watcher ? [watcher] : [])],
      hasSuggestion: its !== null && (isBetter(suits?.idle) || isBetter(suits?.sizes)),
      projects: projects.map((p) => p.name),
      next: [...new Set(projects.flatMap((p) => p.accounts.slice(p.accounts.indexOf(name) + 1, p.accounts.indexOf(name) + 2)))], // biome-ignore format: a line
      allowed: setup.allowed.filter((a) => a.account === name).map((a) => ("repo" in a ? a.repo : a.folder)),
      holds: holds.map(projectName),
      month: used.accounts.get(name) ?? { machines: 0, up: 0 },
      tokenFile: setup.tokens[name] ?? null,
    };
  });
  const projects = setup.projects.map((p): ProjectView => {
    const broken = s?.broken.find((b) => b.project === p.key)?.error ?? null;
    const key = p.key ?? "";
    const its = p.accounts.flatMap((name) => accounts.find((a) => a.name === name) ?? []);
    const preparedIn = its.flatMap((a): ProjectView["preparedIn"][] => {
      const image = setup.images[a.name];
      if (image?.bases.includes(key)) return [{ image: image.madeAt }];
      return a.own?.use?.holds.bases[key] ? [{ machine: a.name }] : [];
    })[0];
    return {
      ...p,
      ...{ id: `project:${p.file}`, use: used.projects.get(key) ?? null, broken, preparedIn: preparedIn ?? null },
      // (without any account it is heatpipe init that is missing, and not a permission)
      needsYou: p.mistake !== null || broken !== null || (written.length > 0 && p.accounts.length === 0),
    };
  });
  const known = new Set(setup.projects.map((p) => p.key));
  const others = [...used.projects.keys()].filter((key) => !known.has(key)).map(projectName);
  const most = accounts.find((a) => a.name === suiting.most) ?? accounts[0];
  return { accounts, projects, others: [...new Set(others)], setup, stayed: used.stayed, first: most?.id ?? LAPTOP };
}
