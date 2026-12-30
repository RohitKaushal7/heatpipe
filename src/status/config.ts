import path from "node:path";
import { tilde } from "../commands/common.ts";
import { TITLES } from "../laptop/cloud.ts";
import { isCloud, moreOf, type RouteConfig } from "../laptop/config.ts";
import { C, heat } from "./colors.ts";
import { drawFoot, EDGE, whole } from "./frame.ts";
import { type Advice, ENOUGH_DAYS, type Learned, type Option } from "./learn.ts";
import { about, took } from "./past.ts";
import { clean, cut, hhmm, monthOf, type Sheet, widthOf } from "./sheet.ts";
import type { Spot, View } from "./view.ts";
import { type AccountView, type ConfigView, LAPTOP, type ProjectView, type Side, type Suits } from "./views.ts";

// The accounts, the projects and what is set for the laptop: a list on the left, and all of the chosen one on the right. An account
// has with it what would suit better, a project what became of its commands. Nothing can be changed here, only looked at and opened.

/** The rows where the list and the chosen one's name are, and where what is said of it begins. */
const [TOP, BELOW] = [3, 5];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 2 ** 30;
const WIDEST = 60;
/** From a label to what it labels. */
const LABEL = 15;
/** The idle times that have a bar, besides the one that is set and the one that is suggested. */
const SHOWN = [2, 5, 10, 15, 20, 30, 60];
/** From here on it is worth a word that all cores are busy, and that a run nearly takes as long as it may. */
const [OFTEN, NEARLY] = [0.2, 0.8];

const dollars = (n: number) => (n >= 9.95 ? `$${Math.round(n)}` : `$${n.toFixed(2).replace(/\.00$/, "")}`);
const minutes = (n: number) => `${n} min`;
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
/** "at 10:44", or "on 29 Dec" for another day. */
const when = (at: number, now: number) =>
  new Date(at).toDateString() === new Date(now).toDateString()
    ? `at ${hhmm(at)}`
    : `on ${new Date(at).getDate()} ${monthOf(at)}`;

/** One line of the screen. */
type Line = (y: number) => void;
/** Lines that are shown together or not at all. Where there isn't room for everything the highest rank goes first, and nought never. */
type Row = { rank: number; lines: Line[] /** They go together. */; set?: "bars" | "bar" };
/** What goes first when the window is too low: what says that there is nothing, then the bars, then what is seldom looked for. */
const RANK = { nothing: 100, bar: 95, bars: 90, rare: 80, some: 60, more: 40, keep: 0 };

/** `mistake`: what is wrong with waiting_costs. */
type Options = { now: number; waitingCosts: number; mistake: string | null };
export function drawConfig(s: Sheet, v: View, m: ConfigView | null, o: Options): Spot[] {
  const last: [string, string][] = [["tab", "next screen"], ["q", "quit"]]; // biome-ignore format: a line of keys
  if (!m) {
    drawFoot(s, v, last, o.now);
    return [];
  }
  const ids = [...m.accounts, ...m.projects].map((x) => x.id);
  const chosen = v.setup === LAPTOP || ids.includes(v.setup ?? "") ? v.setup! : m.first;
  const g = placesOf(s, m);
  const spots = drawList(s, g, m, chosen, o);

  const p = penFor(s, g);
  const account = m.accounts.find((a) => a.id === chosen);
  const project = m.projects.find((x) => x.id === chosen);
  const file = project?.file ?? m.setup.file;
  s.text("›", g.label - 2, TOP, heat(0.72), { bold: true });
  const name = cut(clean(account?.name ?? project?.name ?? "This laptop"), 24);
  s.text(name, g.label, TOP, C.ink, { bold: true });
  const x = g.label + widthOf(name) + 3;
  if (project) spots.push(...p.link(project.file, x, TOP));
  if (account) s.text(cut(clean(whereOf(account)), s.width - EDGE - x), x, TOP, C.soft);

  const opened: Spot[] = [];
  const groups = account
    ? accountRows(s, p, account, o.now)
    : project
      ? projectRows(s, p, project, m, o.now)
      : laptopRows(p, m, o, opened);
  const bottom = s.height - 3;
  const { shown, left, isTight } = fitInto(groups, bottom - BELOW);
  const end = left > 0 ? bottom - 2 : bottom; // (what is left out has the last line, after a free one)
  let y = BELOW;
  for (const group of shown) {
    for (const draw of group.flatMap((r) => r.lines)) if (y < end) draw(y++);
    if (!isTight) y++;
  }
  if (left > 0) p.below(`${left} more ${left === 1 ? "line" : "lines"} in a taller window`, C.dim)[0]!(bottom - 1);
  spots.push(...opened);
  // (e works wherever its path is, or isn't)
  if (file && !spots.some(({ is }) => "open" in is)) spots.push({ x: 0, y: 0, w: 0, h: 0, is: { open: file } });
  const open: [string, string][] = file ? [["e", `open ${cut(clean(path.basename(file)), 24)}`]] : [];
  drawFoot(s, v, [["↑↓", "choose"], ...open, ...last], o.now);
  return spots;
}

/** What there is room for, with a line for how much there isn't. */
function fitInto(groups: Row[][], room: number): { shown: Row[][]; left: number; isTight: boolean } {
  let shown = groups;
  let left = 0;
  const lines = () => shown.flat().reduce((sum, r) => sum + r.lines.length, 0);
  const tall = () => lines() + shown.filter((g) => g.length > 0).length - 1 + (left > 0 ? 2 : 0);
  while (tall() > room) {
    const all = shown.flat();
    const rank = Math.max(0, ...all.map((r) => r.rank));
    if (rank === 0) break;
    const least = all.findLast((r) => r.rank === rank)!;
    const isGone = (r: Row) => r === least || (least.set === "bars" && r.set === "bars");
    if (!least.set && least.rank < RANK.nothing) left++; // (nobody misses a bar, or a "none")
    shown = shown.map((g) => g.filter((r) => !isGone(r)));
  }
  return { shown: shown.filter((g) => g.length > 0), left, isTight: tall() > room };
}

type Places = {
  /** How wide the list's names are, and where what is beside them begins. Null: there is no room for that. */
  name: number;
  beside: number | null;
  /** Where the list ends, and where the labels and the values begin. */
  end: number;
  label: number;
  value: number;
};
const kindOf = (a: AccountView): string => (!a.written ? "" : isCloud(a.written) ? TITLES[a.written.cloud] : "your machine"); // biome-ignore format: a line
function placesOf(s: Sheet, m: ConfigView): Places {
  const longest = Math.max(8, ...[...m.accounts, ...m.projects].map((x) => widthOf(clean(x.name))));
  const name = Math.min(16, longest);
  const kinds = [...m.accounts.map(kindOf), ...m.projects.map((p) => p.accounts.join(", ")), "suggestion"];
  const beside = EDGE + name + 2;
  // (beside "This laptop" there may be a word too)
  const end = Math.max(beside + Math.min(12, Math.max(...kinds.map(widthOf))), EDGE + 22);
  const label = end + 4;
  if (s.width - EDGE - label - LABEL >= 44) return { name, beside, end, label, value: label + LABEL };
  const short = Math.max("This laptop".length, name);
  const from = EDGE + short + 6;
  return { name: short, beside: null, end: EDGE + short + 2, label: from, value: from + LABEL };
}

/** Everything that can be chosen, with what it belongs to beside it, or that it has something to say. */
function drawList(s: Sheet, g: Places, m: ConfigView, chosen: string, o: Options): Spot[] {
  type Item = { id: string; name: string; beside: string; mark: [string, string] | null };
  const bad = (is: boolean): [string, string] | null => (is ? ["needs you", C.bad] : null);
  const accounts = m.accounts.map((a): Item => {
    const mark = bad(a.trouble.length > 0) ?? (a.hasSuggestion ? ["suggestion", C.good] : null);
    return { id: a.id, name: a.name, beside: kindOf(a), mark };
  });
  const projects = m.projects.map(
    (p): Item => ({ id: p.id, name: p.name, beside: p.accounts.join(", "), mark: bad(p.needsYou) }),
  );
  const laptop: Item = {
    ...{ id: LAPTOP, name: "This laptop", beside: "" },
    mark: bad(m.setup.mistake !== null || o.mistake !== null),
  };
  const wide = g.end - EDGE;
  const names = wrap(m.others.map(clean).join(", "), wide, 3);
  type Entry = Item | { title: string } | { text: string } | null;
  const titled = (title: string, list: Item[], none: string): Entry[] => [{ title }, ...(list.length > 0 ? list : [{ text: none }]), null]; // biome-ignore format: a line
  let all: Entry[] = [
    ...titled("Accounts", accounts, m.setup.accounts ? "none yet" : "can't be read"),
    ...titled("Projects", projects, "none yet"),
    laptop,
  ];
  const room = s.height - 3 - TOP;
  if (m.others.length > 0 && all.length + 2 + names.length <= room)
    all.push(null, { text: "Also ran" }, ...names.map((text) => ({ text })));
  if (all.length > room) all = all.filter((x) => x !== null);
  // The part of a long list with the chosen one in it, and the one after that.
  const at = all.findIndex((x) => x !== null && "id" in x && x.id === chosen);
  const from = Math.max(0, Math.min(at - room + 2, all.length - room));

  const spots: Spot[] = [];
  for (const [i, x] of all.entries()) {
    const y = TOP + i - from;
    const isSeen = i >= from && i < from + room;
    if (x && "id" in x) {
      const is = { setup: x.id, isOn: x.id === chosen };
      spots.push(isSeen ? { x: 2, y, w: g.end - 2, h: 1, is } : { x: 0, y: 0, w: 0, h: 0, is });
    }
    if (!x || !isSeen) continue;
    if ("title" in x) s.text(x.title, EDGE, y, C.ink, { bold: true });
    else if ("text" in x) s.text(x.text, EDGE, y, C.dim);
    else {
      const isOn = x.id === chosen;
      if (isOn) {
        s.ground(2, y, g.end - 2, 1, C.chosen);
        s.text("›", 2, y, heat(0.72), { bold: true });
      }
      const name = cut(clean(x.name), Math.max(g.name, x.id === LAPTOP ? 11 : 0));
      s.text(name, EDGE, y, C.ink);
      const after = EDGE + widthOf(name) + 1;
      if (g.beside === null) {
        if (x.mark) s.text("●", after, y, x.mark[1]);
        continue;
      }
      const [text, color] = x.mark ?? [x.beside, isOn ? C.soft : C.dim]; // (dim is hard to read on that ground)
      const start = Math.max(g.beside, after + 1);
      s.text(cut(clean(text), g.end - start), start, y, color);
    }
  }
  return spots;
}

/** Lines of at most this width, broken between words. What doesn't fit into so many lines is cut. */
export function wrap(text: string, width: number, most = Number.POSITIVE_INFINITY): string[] {
  const lines: string[] = [];
  for (const word of text.split(" ").filter(Boolean)) {
    const last = lines.at(-1);
    if (last !== undefined && widthOf(last) + 1 + widthOf(word) <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(cut(word, width));
  }
  if (lines.length <= most) return lines;
  return [...lines.slice(0, most - 1), cut(`${lines.slice(most - 1).join(" ")}`, width)];
}
/** As many of a list as there is room for, and how many more there are. */
export function some(list: string[], width: number): string {
  const all = list.map(clean);
  for (let n = all.length; n > 0; n--) {
    const text = [...all.slice(0, n), ...(n < all.length ? [`${all.length - n} more`] : [])].join(", ");
    if (widthOf(text) <= width) return text;
  }
  return cut(all.join(", "), width);
}

/** A command without the values it gives to variables: one of them may be a secret. */
export const withoutValues = (command: string): string =>
  command.replace(/(^|[\s;&|(])([A-Za-z_]\w*)=(?:"[^"]*"|'[^']*'|[^\s;&|)"'])+/g, "$1$2=…");

/** Writes what is said of the chosen one: labels, and beside them values. */
type Pen = ReturnType<typeof penFor>;
function penFor(s: Sheet, g: Places) {
  const room = s.width - EDGE - g.value;
  const below = (text: string, color: string, most?: number): Line[] =>
    wrap(clean(text), room, most).map((line) => (y) => s.text(line, g.value, y, color));
  const labelled = (label: string, lines: Line[]): Line[] => [
    (y) => {
      s.text(label, g.label, y, C.soft);
      lines[0]?.(y);
    },
    ...lines.slice(1),
  ];
  type Said = { note?: string; color?: string; noted?: string };
  const self = {
    ...{ room, value: g.value },
    below,
    /** A value, and a note beside it, or beneath it where there isn't room. */
    row(rank: number, label: string, value: string, o: Said = {}): Row {
      const { note = "", color = C.ink, noted = C.soft } = o;
      const text = cut(clean(value), room);
      const isBeside = widthOf(text) + 3 + widthOf(clean(note)) <= room;
      const first: Line = (y) => {
        s.text(text, g.value, y, color);
        if (note && isBeside) s.text(clean(note), g.value + widthOf(text) + 3, y, noted);
      };
      return { rank, lines: [...labelled(label, [first]), ...(note && !isBeside ? below(note, noted) : [])] };
    },
    /** A list, or that there is nothing in it. */
    list: (rank: number, label: string, list: string[], none = "none"): Row =>
      list.length > 0 ? self.row(rank, label, some(list, room)) : self.row(RANK.nothing, label, none, { color: C.dim }),
    /** A sentence instead of a value. */
    text: (rank: number, label: string, text: string, color: string, most?: number): Row => ({
      rank,
      lines: labelled(label, below(text, color, most)),
    }),
    /** A path that can be opened. It is cut at its beginning: the name is what one looks for. */
    link(file: string, x: number, y: number): Spot[] {
      const wide = s.width - EDGE - x;
      let text = clean(tilde(file));
      if (widthOf(text) > wide) while (text && widthOf(text) > wide - 1) text = text.slice(1);
      if (text !== clean(tilde(file))) text = `…${text}`;
      s.text(text, x, y, C.ink, { link: true });
      return [{ x, y, w: widthOf(text), h: 1, is: { open: file } }];
    },
  };
  return self;
}

const whereOf = ({ written }: AccountView): string =>
  !written
    ? ""
    : isCloud(written)
      ? `${TITLES[written.cloud]}, ${written.region}`
      : `your machine, ssh ${written.host}`;

function accountRows(s: Sheet, p: Pen, a: AccountView, now: number): Row[][] {
  const { written, heard } = a;
  const trouble: Row[] = a.trouble.map((text) => ({ rank: RANK.keep, lines: p.below(text, C.bad, 4) }));
  // (what it is allowed to do, and what would suit it better, is nothing one could go by then)
  const lost = a.isGone ? "It is no longer in config.toml." : "config.toml can't be read, see This laptop.";
  if (!written) trouble.push({ rank: RANK.keep, lines: p.below(lost, a.isGone ? C.soft : C.bad) });
  const allowed = [
    p.list(RANK.more, "Owners", written?.owners ?? []),
    p.list(RANK.rare, "Folders", (written?.folders ?? []).map(tilde)),
    ...(a.allowed.length > 0 ? [p.list(RANK.more, "Also allowed", a.allowed.map(tilde))] : []),
    p.list(RANK.some, "Projects", a.projects),
  ];
  if (written && !isCloud(written)) {
    const load = a.own?.up ? a.own.use?.load : undefined;
    const cpus = written.cpus ?? load?.cores.length;
    const memory = written.memory ?? (load && Math.round(load.ramOf / GB));
    const parts = [cpus ? count(cpus, "CPU") : "", memory ? `${memory} GB` : ""].filter(Boolean).join(", ");
    const state = a.own
      ? a.own.up
        ? p.row(RANK.keep, "Now", "up", { color: C.good })
        : p.row(RANK.keep, "Now", "away", { note: "it doesn't answer" })
      : p.row(RANK.keep, "Now", "not connected", { note: "the next command connects to it" });
    return [
      trouble,
      [...(a.own === undefined ? [] : [state]), ...(parts ? [p.row(RANK.more, "May use", parts)] : [])],
      allowed,
      [
        ...(a.own?.up ? [p.list(RANK.some, "Prepared", a.holds)] : []),
        ...(a.next.length > 0 ? [p.row(RANK.some, "After it", a.next.join(", "), { note: "takes its commands while it is full or away" })] : []), // biome-ignore format: a line
      ],
    ];
  }

  const { suits } = a;
  const money: Row[] = [];
  if (heard && suits) {
    const { byEnd, reachedAt } = suits.facts.month;
    const day = reachedAt === null ? "" : `${new Date(reachedAt).getDate()} ${monthOf(reachedAt)}`;
    const note =
      reachedAt === null
        ? `about ${dollars(byEnd)} by its end`
        : reachedAt <= now
          ? "the limit is reached"
          : `at this pace you will reach it on ${day}`;
    const spent = `$${heard.spent.toFixed(2)} of ${whole(heard.limit)}`;
    money.push(p.row(RANK.keep, "This month", spent, { note, noted: reachedAt === null ? C.soft : C.bad }));
  } else if (written) money.push(p.row(RANK.keep, "Monthly limit", whole(written.monthlyLimit)));

  const rest: Row[] = [];
  if (heard) {
    const { machines, up } = a.month;
    rest.push(
      p.row(
        RANK.rare,
        "Machines",
        machines > 0 ? `${machines} this month` : "none this month",
        machines > 0 ? { note: `up for ${about(up)}` } : {},
      ),
    );
    if (written && isCloud(written)) {
      const { maxMachines, extraAfter } = moreOf(written);
      const isOne = maxMachines === 1;
      const note = isOne ? "commands wait while it is full" : `one more for a wait of over ${minutes(extraAfter)}`;
      rest.push(p.row(isOne ? RANK.rare : RANK.some, "At once", isOne ? "1 machine" : `up to ${maxMachines} machines`, { note })); // biome-ignore format: a line
    }
    const image = heard.image && `${(heard.image.bytes / 1e9).toFixed(1)} GB, ${about(now - heard.image.madeAt)} old`;
    const holds = a.holds.length > 0 ? `holds ${some(a.holds, p.room - 6)}` : "";
    rest.push(p.row(RANK.some, "Saved image", image ?? "none yet", image ? { note: holds } : { color: C.dim }));
    // (what is wrong with it stands at the top)
    if (heard.watcher?.ok !== false) {
      const { watcher } = heard;
      const isOracle = written !== null && written.cloud === "oracle";
      const [value, note] = watcher
        ? ["on", watcher.ok === null ? "not asked yet" : `all well ${when(watcher.askedAt, now)}`]
        : isOracle
          ? ["not needed", "a machine there stops itself"]
          : ["none", "heatpipe watcher on adds one"];
      rest.push(p.row(RANK.some, "Watcher", value, { note }));
    }
    rest.push(p.row(RANK.rare, "Token", a.tokenFile ? `in ${tilde(a.tokenFile)}` : "in the keychain"));
  }
  return written ? [trouble, money, ...suitRows(s, p, a), allowed, rest] : [trouble, money, rest];
}

/** What is set, what would suit better, and how sure that is: the idle time, then the size and the longest run. */
function suitRows(s: Sheet, p: Pen, a: AccountView): Row[][] {
  const { suits: m, written, heard } = a;
  const cloud = written && isCloud(written) ? written : null;
  if (!m) {
    if (!cloud) return [];
    return [
      [
        p.row(RANK.keep, "Idle time", minutes(cloud.idleMinutes)),
        p.row(RANK.keep, "Machine size", cloud.size),
        p.row(RANK.some, "Longest run", `${cloud.maxRunHours} h`),
      ],
    ];
  }
  // (in an account's table: at the top of the file it would be passed over without a word)
  const table = `[accounts.${/^[\w-]+$/.test(a.name) ? a.name : JSON.stringify(a.name)}]`;
  const under = (line: string) => {
    const [long, short] = [`${line} under ${table} in config.toml`, `${line} under ${table}`];
    return widthOf(long) <= p.room ? [long] : widthOf(short) <= p.room ? [short] : [line, `under ${table}`];
  };
  const bars = m.idle?.advice.is === "learning" ? [] : barsOf(m.idle, SHOWN, minutes);
  const sizes = m.sizes?.advice.is === "learning" ? [] : barsOf(m.sizes, null, (slug) => slug);
  const drawn = barRows(s, p, bars, sizes);
  const idle = partOf(s, p, "Idle time", {
    ...{ value: minutes(m.idleMinutes), learned: m.idle, name: minutes, isAtMost: false },
    range: (from, to) => `${from} to ${to} min cost about the same`,
    write: (value) => under(`idle_minutes = ${value}`),
    nothing: `learning, 0 of ${ENOUGH_DAYS} days`,
  });
  const size = partOf(s, p, "Machine size", {
    ...{ value: m.size ?? "–", learned: m.sizes, name: (slug: string) => slug, isAtMost: true },
    range: (from, to) => `${from} to ${to} cost about the same`,
    // (at Oracle all sizes have the same disk, so the next machine starts from the one that is kept)
    write: (value) => [
      ...under(`size = "${value}"`),
      ...(cloud?.cloud === "oracle" ? [] : ["The next start is from plain Ubuntu (3 minutes)"]),
    ],
    nothing: "nothing to compare it with yet",
  });
  const is = heard?.sizes?.find((x) => x.slug === m.size);
  const parts = is ? [count(is.cpus, "CPU"), `${Math.round(is.memory / GB)} GB`, `$${is.price.toFixed(2)}/h`] : [];
  if (is && cloud?.disk !== undefined) parts.push(`${cloud.disk} GB disk`);
  // (with two sizes in the line above it, it says which one it means)
  const whose = m.sizes?.advice.is === "better" ? `${m.size}: ` : "";
  const about: Row[] = parts.length > 0 ? [{ rank: RANK.more, lines: p.below(whose + parts.join(", "), C.soft) }] : [];
  // All cores were busy a lot: a bigger machine might be faster, but how much the record can't say.
  if (m.sizes && m.allBusy !== null && m.allBusy >= OFTEN) {
    const text = `all ${m.sizes.cpus} cores busy in ${Math.round(m.allBusy * 100)}% of its busy minutes`;
    about.push({ rank: RANK.some, lines: p.below(text, C.soft) });
  }
  return [
    [...idle.head, ...drawn.idle, ...idle.foot],
    [...size.head, ...about, ...drawn.sizes, ...size.foot],
    longestRun(p, m),
  ];
}
function longestRun(p: Pen, m: Suits): Row[] {
  if (m.maxRunHours === null) return [];
  const ms = m.facts.longest?.ms ?? 0;
  const note = ms > 0 ? `the longest took ${took(ms)}` : "no runs yet";
  const noted = ms >= NEARLY * m.maxRunHours * HOUR ? C.bad : C.soft;
  return [p.row(noted === C.bad ? RANK.keep : RANK.some, "Longest run", `${m.maxRunHours} h`, { note, noted })];
}

type Part<V> = {
  /** What is set. */
  value: string;
  learned: Learned<V> | null;
  name(value: V): string;
  range(from: V, to: V): string;
  /** The line for the configuration, and what else there is to know. */
  write(value: V): string[];
  /** With nothing learned. */
  nothing: string;
  /** How much longer it takes is the most it could be. */
  isAtMost: boolean;
};
/** A setting: what is set and what would suit better, then what that changes; and after its bars, what to write. */
function partOf<V>(s: Sheet, p: Pen, title: string, o: Part<V>): { head: Row[]; foot: Row[] } {
  const advice: Advice<V> | null = o.learned?.advice ?? null;
  const rows = (first: Row, ...texts: string[]): Row[] => [
    { ...first, lines: [...first.lines, ...texts.flatMap((text) => p.below(text, C.soft))] },
  ];
  const said = (note: string, noted = C.dim) => p.row(RANK.keep, title, o.value, { note, noted });
  if (!advice) return { head: [said(o.nothing)], foot: [] };
  if (advice.is === "learning") return { head: [said(`learning, ${advice.days} of ${ENOUGH_DAYS} days`)], foot: [] };
  if (advice.is === "alone") return { head: [said("there is no smaller size to compare it with")], foot: [] };
  if (advice.is === "fits") {
    const range = advice.from === advice.to ? [] : [o.range(advice.from, advice.to)];
    return { head: rows(said("fits you", C.good), ...range), foot: [] };
  }
  if (advice.is === "unsure")
    return { head: rows(said("not sure yet"), `${o.name(advice.value)} would cost less, but not on enough days`), foot: [] }; // biome-ignore format: a line
  const of = (value: V) => o.learned!.options.find((x) => x.value === value)!;
  const first = p.row(RANK.keep, title, o.value);
  const draw: Line = (y) => {
    first.lines[0]!(y);
    let x = p.value + widthOf(o.value) + 2;
    s.text("→", x, y, C.dim);
    s.text(o.name(advice.value), x + 3, y, C.ink, { bold: true });
    x += 3 + widthOf(o.name(advice.value)) + 3;
    s.text(advice.sure, x, y, C.good);
  };
  return {
    head: rows(
      { rank: RANK.keep, lines: [draw] },
      ...inOneLine(changes(of(o.learned!.now), of(advice.value), o.isAtMost), p.room),
    ),
    foot: [{ rank: RANK.keep, lines: o.write(advice.value).flatMap((text) => p.below(text, C.dim)) }],
  };
}
/** What another value changes, on both sides: it may cost more money and save waiting, or the other way round. */
function changes(now: Option<unknown>, then: Option<unknown>, isAtMost: boolean): string[] {
  const [money, waited] = [then.money - now.money, then.waited - now.waited];
  const parts: string[] = [];
  if (Math.abs(money) >= 0.5)
    parts.push(`$${Math.round(Math.abs(money))} a month ${money > 0 ? "more" : "less"} for machines`);
  if (Math.abs(waited) >= 0.5) {
    const most = isAtMost && waited > 0 ? "up to " : "";
    parts.push(`${most}${about(Math.abs(waited) * MINUTE)} ${waited > 0 ? "more" : "less"} waiting`);
  }
  return parts;
}
/** Together, or each in a line of its own where there isn't room for that. */
const inOneLine = (parts: string[], room: number): string[] =>
  widthOf(parts.join(", ")) <= room ? [parts.join(", ")] : parts.map((x, i) => (i < parts.length - 1 ? `${x},` : x));

type Bar = { label: string; isSet: boolean; isBest: boolean; option: Option<unknown> };
/** The bars there are: of those values, or of all. */
function barsOf<V>(l: Learned<V> | null, only: V[] | null, name: (value: V) => string): Bar[] {
  if (!l) return [];
  const best = l.advice.is === "better" ? l.advice.value : null;
  return l.options.flatMap((option): Bar[] => {
    const [isSet, isBest] = [option.value === l.now, option.value === best];
    if (only && !isSet && !isBest && !only.includes(option.value)) return [];
    return [{ label: name(option.value), isSet, isBest, option }];
  });
}
/** What each value comes to, all on one scale: what the machines cost, and what the waiting counts as. */
function barRows(s: Sheet, p: Pen, idle: Bar[], sizes: Bar[]): { idle: Row[]; sizes: Row[] } {
  const all = [...idle, ...sizes];
  const most = Math.max(0.01, ...all.filter((b) => b.option.over === 0 || b.isSet).map((b) => b.option.total));
  const label = p.value + 2 + Math.max(0, ...all.map((b) => widthOf(b.label)));
  const from = label + 2;
  const right = p.value + p.room;
  const draw = (b: Bar): Row => ({
    ...(b.isSet || b.isBest ? { rank: RANK.bars, set: "bars" as const } : { rank: RANK.bar, set: "bar" as const }),
    lines: [
      (y) => {
        const { option, isSet, isBest } = b;
        const ink = isSet || isBest ? C.ink : C.soft;
        if (isSet) s.text("›", label - widthOf(b.label) - 2, y, heat(0.72), { bold: true });
        s.right(b.label, label, y, ink, { bold: isBest });
        if (option.over > 0) {
          s.text(cut(`not enough memory in ${count(option.over, "minute")}`, right - from), from, y, C.dim);
          return;
        }
        const wide = Math.min(WIDEST, right - from - 7);
        const cells = (n: number) => Math.round((n / most) * wide);
        const [machines, both] = [cells(option.money), Math.max(1, cells(option.total))];
        s.text("█".repeat(machines), from, y, heat(0.68));
        s.text("█".repeat(Math.max(0, both - machines)), from + machines, y, C.cold);
        s.text(dollars(option.total), from + Math.max(machines, both) + 2, y, ink, { bold: isBest });
      },
    ],
  });
  const legend: Row = {
    ...{ rank: RANK.bars, set: "bars" },
    lines: [
      (y) => {
        s.text("█", from, y, heat(0.68));
        s.text("machines", from + 2, y, C.dim);
        s.text("█", from + 12, y, C.cold);
        s.text("waiting, in a month", from + 14, y, C.dim);
      },
    ],
  };
  return {
    idle: idle.length > 0 ? [...idle.map(draw), legend] : [],
    sizes: [...sizes.map(draw), ...(idle.length === 0 && sizes.length > 0 ? [legend] : [])],
  };
}

function projectRows(s: Sheet, p: Pen, x: ProjectView, m: ConfigView, now: number): Row[][] {
  const { place, project, use } = x;
  const trouble: Row[] = x.mistake ? [{ rank: RANK.keep, lines: p.below(x.mistake, C.bad, 5) }] : [];
  const where: Row[] = [];
  if (place) where.push(place.origin ? p.row(RANK.more, "Repo", place.origin) : p.row(RANK.more, "Folder", tilde(place.root))); // biome-ignore format: a line
  if (x.accounts.length > 0) where.push(p.row(RANK.keep, "Runs on", x.accounts.join(", then ")));
  else if (m.setup.accounts?.length === 0)
    where.push(p.row(RANK.keep, "Runs on", "nothing yet", { note: "heatpipe init sets up an account" }));
  // (with a config.toml or a file of its own that can't be read, nobody knows)
  else if (m.setup.accounts && !x.mistake) {
    const text = "No account allows it yet. To allow it, run heatpipe allow in its folder.";
    where.push(p.text(RANK.keep, "Runs on", text, C.bad));
  }
  const failed = use?.failed ? `, ${use.failed} failed` : "";
  const runs = use?.runs ? `${count(use.runs, "run")}${failed}` : use?.here ? "none on a machine" : "no runs";
  where.push(p.row(RANK.keep, "In 30 days", runs));
  if (!project) return [trouble, where];

  const { base, tools } = project;
  const prepared = ((): Row[] => {
    if (!base) return [p.row(RANK.keep, "Prepared", "no", { note: "it has no [base] section", color: C.dim })];
    const because = x.broken && `It failed: ${x.broken.trim().split("\n").at(-1)}`;
    const { preparedIn: at } = x;
    const text = !at
      ? unprepared(x, m)
      : "machine" in at
        ? `on ${at.machine}`
        : `in the saved image, ${about(now - at.image)} old`;
    return [
      because ? p.text(RANK.keep, "Prepared", because, C.bad, 3) : p.row(RANK.keep, "Prepared", text),
      ...(project.branch === "main" ? [] : [p.row(RANK.some, "From branch", project.branch)]),
      p.list(RANK.some, "Installed with", base.install ? [withoutValues(base.install)] : []),
      p.list(RANK.some + 1, "Warmed with", base.warm ? [withoutValues(base.warm)] : []),
      p.list(RANK.rare + 2, "Packages", base.packages),
      p.list(RANK.rare + 1, "Kept folders", base.kept),
      p.list(RANK.rare, "Rebuilt after", base.deps),
    ];
  })();
  const versions = Object.entries(tools?.versions ?? {}).map(([tool, version]) => `${tool} ${version}`);
  return [
    trouble,
    where,
    routeRows(s, p, x, m),
    prepared,
    [
      p.list(RANK.more, "Tools", versions, "as the project's files say"),
      p.list(RANK.some + 2, "From Ubuntu", tools?.apt ?? []),
      p.list(RANK.some + 3, "Script", x.script ? [x.script] : []),
      p.list(RANK.more + 1, "Not sent", project.exclude, "only what git ignores"),
      p.list(
        RANK.more + 2,
        "Variables",
        project.env.map((name) => name.replace(/=.*/s, "")),
      ),
    ],
  ];
}

/** Why nobody can say where its base is. */
function unprepared(x: ProjectView, m: ConfigView): string {
  const its = m.accounts.flatMap((a) => (a.written && x.accounts.includes(a.name) ? [{ a, written: a.written }] : []));
  const away = its.find(({ a, written }) => !isCloud(written) && !a.own?.up);
  if (away) return `not known while ${away.a.name} isn't connected`;
  // (it may be on a machine that is up: that one is saved when it is idle)
  return its.some(({ written }) => isCloud(written)) ? "not in a saved image yet" : "not yet";
}

/** Which commands go to a machine by themselves, how often each did or didn't, and how long it takes there and here. */
function routeRows(s: Sheet, p: Pen, x: ProjectView, m: ConfigView): Row[] {
  const { route } = x.project!;
  if (!route) return [p.row(RANK.keep, "Routed", "nothing", { note: "it has no [route] section", color: C.dim })];
  const right = p.value + Math.min(p.room, 58);
  const [away, awayTook, here] = [right - 20, right - 13, right - 7];
  const head = p.row(RANK.keep, "Routed", "");
  const title: Line = (y) => {
    head.lines[0]!(y);
    s.right("on a machine", awayTook, y, C.dim);
    s.right("laptop", right, y, C.dim);
  };
  const side = (at: Side, runs: number, typical: number, y: number) => {
    if (at.runs === 0) return;
    s.right(`${at.runs}`, runs, y, C.ink);
    s.right(at.typical === null ? "–" : about(at.typical), typical, y, C.soft);
  };
  const rules = [...route.commands, ...route.renders].map((rule, i): Row => {
    const use = x.use?.rules.get(rule);
    const line: Line = (y) => {
      s.text(cut(clean(withoutValues(rule)), away - 5 - p.value), p.value, y, use ? C.ink : C.soft);
      if (!use) return s.right("none", awayTook, y, C.dim);
      side(use.away, away, awayTook, y);
      side(use.here, here, right, y);
    };
    return { rank: i < 3 ? RANK.keep : RANK.more + 3, lines: [line] };
  });
  const off = m.setup.routing === "on" ? [] : p.below("heatpipe is off on this laptop.", C.soft);
  return [
    { rank: RANK.keep, lines: [title, ...off] },
    ...rules,
    staysRow(p, route),
    ...(route.needs.length > 0 ? [p.list(RANK.some, "Also sent", route.needs)] : []),
    ...(route.brings.length > 0 ? [p.list(RANK.some, "Brought back", route.brings)] : []),
  ];
}
/** Which of them are too small for a machine. */
function staysRow(p: Pen, { hereUnder, alwaysHereUnder }: RouteConfig): Row {
  const [cold, always] = [hereUnder, alwaysHereUnder].map((ms) => `${Math.round(ms / 100) / 10} s`);
  if (hereUnder <= alwaysHereUnder) return alwaysHereUnder > 0 ? p.row(RANK.more, "Stays local", `under ${always}`) : p.list(0, "Stays local", [], "nothing"); // biome-ignore format: a line
  if (alwaysHereUnder === 0) return p.row(RANK.more, "Stays local", `under ${cold}`, { note: "with no machine up" });
  const all = `under ${always}, or ${cold} with no machine up`;
  return p.text(RANK.more, "Stays local", all, C.ink);
}

/** What isn't about one account or project. */
function laptopRows(p: Pen, m: ConfigView, o: Options, spots: Spot[]): Row[][] {
  const { setup } = m;
  const cents = Math.round(o.waitingCosts * 1000) / 10;
  const worth = cents >= 100 ? `$${o.waitingCosts.toFixed(2)}` : cents > 0 ? count(cents, "cent") : "nothing";
  const stayed = m.stayed.map((k) => `${k.runs} runs of ${k.project}: ${k.reason}`);
  const link: Row = { rank: RANK.keep, lines: [] };
  const { file } = setup;
  if (file) {
    const { lines } = p.row(RANK.keep, "Config file", "");
    link.lines = [
      (y) => {
        lines[0]!(y);
        spots.push(...p.link(file, p.value, y));
      },
    ];
  }
  return [
    setup.mistake ? [p.text(RANK.keep, "config.toml", setup.mistake, C.bad, 5)] : [],
    m.accounts.length === 0 && !setup.mistake
      ? [p.row(RANK.keep, "Accounts", "none yet", { note: "heatpipe init sets one up" })]
      : [],
    [
      setup.routing === "on"
        ? p.row(RANK.keep, "Routing", "on", { note: "t turns heatpipe off" })
        : setup.routing === "off"
          ? p.row(RANK.keep, "Routing", "off", { note: "heatpipe is off. t turns it on" })
          : p.row(RANK.keep, "Routing", "never switched on", { note: "heatpipe on switches it on" }),
      ...(stayed.length > 0 ? stayed : ["nothing that a setting could change"]).map((text, i) =>
        p.text(RANK.more, i === 0 ? "Ran locally" : "", text, stayed.length > 0 ? C.ink : C.dim, 3),
      ),
    ],
    [
      o.mistake
        ? p.text(RANK.keep, "Waiting", o.mistake, C.bad, 3)
        : p.row(RANK.keep, "Waiting", `${worth} a minute`, { note: "for the suggestions" }),
      p.row(RANK.more, "Output", setup.keepsOutput ? "last 200 lines, for a week" : "not kept"),
      setup.check
        ? p.row(RANK.more, "Check", "every 15 minutes", {
            note: setup.check.at === null ? "" : `last ${when(setup.check.at, o.now)}`,
          })
        : p.row(RANK.more, "Check", "none", { color: C.dim }),
    ],
    [...(file ? [link] : []), p.row(RANK.more, "Record", tilde(setup.record))],
  ];
}
