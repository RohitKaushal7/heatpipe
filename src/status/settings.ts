import { C, heat } from "./colors.ts";
import { drawFoot, EDGE, whole } from "./frame.ts";
import { type Advice, ENOUGH_DAYS, type Learned, type Option } from "./learn.ts";
import { about, took } from "./past.ts";
import { clean, cut, monthOf, type Sheet, widthOf } from "./sheet.ts";
import type { Spot, View } from "./view.ts";
import type { SettingsView } from "./views.ts";

// What would suit the way one works: for each setting what is set, what the record speaks for, how sure that is and what it would
// change. Below that a bar for each value, all on one scale: what the machines cost, and what the waiting counts as.

const TOP = 5;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Where the values are, where the numbers beside the bars end, and where the bars begin. */
const [VALUE, LABEL, BAR] = [19, 27, 30];
const WIDEST = 60;
/** The idle times that have a bar, besides the one that is set and the one that is suggested. */
const SHOWN = [2, 5, 10, 15, 20, 30, 60];
/** From here on it is worth a word that all cores are busy, and that a run nearly takes as long as it may. */
const [OFTEN, NEARLY] = [0.2, 0.8];

/** One line of the screen. */
type Line = (y: number) => void;
type Bar = { label: string; isSet: boolean; isBest: boolean; option: Option<unknown> };
const dollars = (n: number) => (n >= 9.95 ? `$${Math.round(n)}` : `$${n.toFixed(2).replace(/\.00$/, "")}`);
const minutes = (n: number) => `${n} min`;

/** `config`: where config.toml is, if there is one. */
type Options = { now: number; mistake: string | null; config: string | null };
export function drawSettings(s: Sheet, v: View, m: SettingsView, o: Options): Spot[] {
  drawLead(s, m, o.mistake);
  const open: [string, string][] = o.config ? [["e", "open config.toml"]] : [];
  drawFoot(s, v, [...open, ["tab", "next screen"], ["q", "quit"]], o.now);
  if (!m.isHeard) return drawConfig(s, o.config, TOP);
  let top = TOP;
  if (m.account && m.trouble) {
    s.text(cut(clean(m.trouble), s.width - 2 * EDGE), EDGE, 4, C.bad);
    top++;
  }
  if (!m.account) {
    const why = m.trouble ?? "heatpipe suggests settings for cloud accounts, and there is none yet.";
    s.text(cut(clean(why), s.width - 2 * EDGE), EDGE, TOP + 1, m.trouble ? C.bad : C.soft);
    return drawConfig(s, o.config, TOP + 3);
  }

  // (in an account's table: at the top of the file it would be passed over without a word)
  const table = `[accounts.${/^[\w-]+$/.test(m.account) ? m.account : JSON.stringify(m.account)}]`;
  const under = (line: string) => {
    const long = `${line} under ${table} in config.toml`;
    return widthOf(long) <= s.width - EDGE - VALUE ? long : `${line} under ${table}`;
  };
  const idle = partOf(s, "Idle time", {
    ...{ value: minutes(m.idleMinutes), learned: m.idle, name: minutes, isAtMost: false },
    range: (from, to) => `${from} to ${to} min cost about the same`,
    write: (value) => [under(`idle_minutes = ${value}`)],
    nothing: `learning, 0 of ${ENOUGH_DAYS} days`,
  });
  const size = partOf(s, "Machine size", {
    ...{ value: m.size ?? "–", learned: m.sizes, name: (slug: string) => slug, isAtMost: true },
    range: (from, to) => `${from} to ${to} cost about the same`,
    write: (value) => [under(`size = "${value}"`), "The next start is from plain Ubuntu (3 minutes)"],
    nothing: "nothing to compare it with yet",
  });
  const cores = m.sizes && m.allBusy !== null && m.allBusy >= OFTEN ? [coresLine(s, m)] : [];
  const facts = factLines(s, m, o.now);
  const spots: Spot[] = [];
  const link: Line[] = o.config ? [(y) => void spots.push(...drawConfig(s, o.config, y))] : [];

  // What there is no room for goes: bars from the longest idle time on, all bars, the line with the cores, the facts from the last on.
  const room = s.height - 3 - top;
  let bars = m.idle?.advice.is === "learning" ? [] : barsOf(m.idle, SHOWN, minutes);
  let sizes = m.sizes?.advice.is === "learning" ? [] : barsOf(m.sizes, null, (slug) => slug);
  const canGo = (b: Bar) => !b.isSet && !b.isBest;
  const hasBars = () => bars.length + sizes.length > 0;
  const taken = () => {
    const parts = [idle.head.length + idle.foot.length + bars.length + (hasBars() ? 1 : 0)];
    parts.push(size.head.length + size.foot.length + sizes.length + cores.length);
    if (facts.length + link.length > 0) parts.push(facts.length + link.length);
    return parts.reduce((sum, n) => sum + n + 1, -1);
  };
  while (taken() > room && bars.some(canGo)) bars = bars.toSpliced(bars.findLastIndex(canGo), 1); // biome-ignore format: a line
  if (taken() > room) [bars, sizes] = [[], []];
  if (taken() > room) cores.length = 0;
  while (taken() > room && facts.length > 0) facts.pop();

  const all = [...bars, ...sizes].filter((b) => b.option.over === 0 || b.isSet);
  const most = Math.max(0.01, ...all.map((b) => b.option.total));
  const line = (b: Bar): Line => barLine(s, b, most);
  const legend: Line[] = [(y) => drawLegend(s, y)];
  const parts = [
    [...idle.head, ...bars.map(line), ...(bars.length > 0 ? legend : []), ...idle.foot],
    [
      ...size.head,
      ...sizes.map(line),
      ...(bars.length === 0 && sizes.length > 0 ? legend : []),
      ...cores,
      ...size.foot,
    ],
    [...facts, ...link],
  ];
  let y = top;
  for (const part of parts.filter((x) => x.length > 0)) {
    for (const draw of part) draw(y++);
    y++;
  }
  return spots;
}

/** Where all of it is set, as a link. */
function drawConfig(s: Sheet, config: string | null, y: number): Spot[] {
  if (!config) return [];
  const room = s.width - EDGE - VALUE;
  const file = clean(config);
  // (cut at its beginning: the name is what one looks for)
  const text = widthOf(file) <= room ? file : `…${file.slice(1 - room)}`;
  s.text("Config file", EDGE, y, C.soft);
  s.text(text, VALUE, y, C.ink, { link: true });
  return [{ x: VALUE, y, w: widthOf(text), h: 1, is: { open: true } }];
}

/** From how much it was learned, and what waiting counts as. */
function drawLead(s: Sheet, m: SettingsView, mistake: string | null): void {
  const days = m.idle?.days ?? 0;
  const lead = days > 0 ? `Learned from ${days} ${days === 1 ? "day" : "days"}` : "Learning from your days";
  s.text(lead, EDGE, 3, C.ink, { bold: true });
  const x = EDGE + lead.length + 3;
  const cents = Math.round(m.waitingCosts * 1000) / 10;
  const worth =
    cents >= 100
      ? `$${m.waitingCosts.toFixed(2)}`
      : cents > 0
        ? `${cents} ${cents === 1 ? "cent" : "cents"}`
        : "nothing";
  const whose = m.isOneOfSeveral && m.account ? `${m.account}, ` : "";
  const text = mistake ?? `${whose}a minute of waiting counts as ${worth}`;
  s.text(cut(clean(text), s.width - EDGE - x), x, 3, mistake ? C.bad : C.soft);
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
function partOf<V>(s: Sheet, title: string, o: Part<V>): { head: Line[]; foot: Line[] } {
  const advice: Advice<V> | null = o.learned?.advice ?? null;
  const below = (text: string, color: string): Line => {
    return (y) => s.text(cut(text, s.width - EDGE - VALUE), VALUE, y, color);
  };
  const first: Line = (y) => {
    s.text(title, EDGE, y, C.ink, { bold: true });
    s.text(o.value, VALUE, y, C.ink);
    let x = VALUE + widthOf(o.value) + 2;
    const say = (text: string, color: string, bold = false) => {
      s.text(text, x, y, color, { bold });
      x += widthOf(text) + 2;
    };
    if (advice?.is === "better") {
      say("→", C.dim);
      say(o.name(advice.value), C.ink, true);
      x++;
      say(advice.sure, C.good);
    } else {
      x++;
      if (!advice) say(o.nothing, C.dim);
      else if (advice.is === "fits") say("fits you", C.good);
      else if (advice.is === "learning") say(`learning, ${advice.days} of ${ENOUGH_DAYS} days`, C.dim);
      else say(advice.is === "alone" ? "there is no smaller size to compare it with" : "not sure yet", C.dim);
    }
  };
  if (advice?.is === "fits" && advice.from !== advice.to)
    return { head: [first, below(o.range(advice.from, advice.to), C.soft)], foot: [] };
  if (advice?.is === "unsure")
    return {
      head: [first, below(`${o.name(advice.value)} would cost less, but not on enough days`, C.soft)],
      foot: [],
    };
  if (advice?.is !== "better" || !o.learned) return { head: [first], foot: [] };
  const of = (value: V) => o.learned!.options.find((x) => x.value === value)!;
  const change = changes(of(o.learned.now), of(advice.value), o.isAtMost);
  return { head: [first, below(change, C.soft)], foot: o.write(advice.value).map((text) => below(text, C.dim)) };
}
/** What another value changes, on both sides: it may cost more money and save waiting, or the other way round. */
function changes(now: Option<unknown>, then: Option<unknown>, isAtMost: boolean): string {
  const [money, waited] = [then.money - now.money, then.waited - now.waited];
  const parts: string[] = [];
  if (Math.abs(money) >= 0.5)
    parts.push(`$${Math.round(Math.abs(money))} a month ${money > 0 ? "more" : "less"} for machines`);
  if (Math.abs(waited) >= 0.5) {
    const most = isAtMost && waited > 0 ? "up to " : "";
    parts.push(`${most}${about(Math.abs(waited) * MINUTE)} ${waited > 0 ? "more" : "less"} waiting`);
  }
  return parts.join(", ");
}

/** The bars there are: of those values, or of all. */
function barsOf<V>(l: Learned<V> | null, some: V[] | null, name: (value: V) => string): Bar[] {
  if (!l) return [];
  const best = l.advice.is === "better" ? l.advice.value : null;
  return l.options.flatMap((option): Bar[] => {
    const [isSet, isBest] = [option.value === l.now, option.value === best];
    if (some && !isSet && !isBest && !some.includes(option.value)) return [];
    return [{ label: name(option.value), isSet, isBest, option }];
  });
}
const barLine =
  (s: Sheet, b: Bar, most: number): Line =>
  (y) => {
    const { option, label, isSet, isBest } = b;
    const ink = isSet || isBest ? C.ink : C.soft;
    if (isSet) s.text("›", LABEL - widthOf(label) - 2, y, heat(0.72), { bold: true });
    s.right(label, LABEL, y, ink, { bold: isBest });
    if (option.over > 0) {
      s.text(`not enough memory in ${option.over} ${option.over === 1 ? "minute" : "minutes"}`, BAR, y, C.dim);
      return;
    }
    const wide = Math.min(WIDEST, s.width - EDGE - BAR - 7);
    const cells = (n: number) => Math.round((n / most) * wide);
    const [machines, all] = [cells(option.money), Math.max(1, cells(option.total))];
    s.text("█".repeat(machines), BAR, y, heat(0.68));
    s.text("█".repeat(Math.max(0, all - machines)), BAR + machines, y, C.cold);
    s.text(dollars(option.total), BAR + Math.max(machines, all) + 2, y, ink, { bold: isBest });
  };
function drawLegend(s: Sheet, y: number): void {
  s.text("█", BAR, y, heat(0.68));
  s.text("machines", BAR + 2, y, C.dim);
  s.text("█", BAR + 13, y, C.cold);
  s.text("waiting, in a month", BAR + 15, y, C.dim);
}

/** All cores were busy a lot: a bigger machine might be faster, but how much the record can't say. */
const coresLine =
  (s: Sheet, m: SettingsView): Line =>
  (y) => {
    const cpus = m.sizes!.cpus;
    const text = `all ${cpus} cores were busy in ${Math.round(m.allBusy! * 100)}% of its busy minutes`;
    s.text(cut(text, s.width - EDGE - VALUE), VALUE, y, C.soft);
  };

/** What can be counted, a line each. */
function factLines(s: Sheet, m: SettingsView, now: number): Line[] {
  const { facts } = m;
  if (!facts) return [];
  const fact = (name: string, value: string, text: string, color: string): Line => {
    return (y) => {
      const x = value ? VALUE + Math.max(5, widthOf(value)) + 3 : VALUE;
      s.text(name, EDGE, y, C.soft);
      s.text(value, VALUE, y, C.ink);
      s.text(cut(clean(text), s.width - EDGE - x), x, y, color);
    };
  };
  const { byEnd, limit, reachedAt } = facts.month;
  const day = reachedAt === null ? "" : `${new Date(reachedAt).getDate()} ${monthOf(reachedAt)}`;
  const month =
    reachedAt === null
      ? `this month will cost about ${dollars(byEnd)}`
      : reachedAt <= now
        ? "the limit is reached"
        : `at this pace you will reach it on ${day}`;
  const lines = [fact("Monthly limit", whole(limit), month, reachedAt === null ? C.soft : C.bad)];
  if (m.maxRunHours !== null) {
    const { ms } = facts.longest ?? { ms: 0 };
    const text = ms > 0 ? `the longest took ${took(ms)}` : "no runs yet";
    lines.push(fact("Longest run", `${m.maxRunHours} h`, text, ms >= NEARLY * m.maxRunHours * HOUR ? C.bad : C.soft));
  }
  for (const [i, k] of facts.kept.entries())
    lines.push(fact(i === 0 ? "Ran locally" : "", "", `${k.runs} runs of ${k.project}: ${k.reason}`, C.soft));
  if (facts.kept.length === 0)
    lines.push(fact("Ran locally", "", "nothing happened often enough to suggest a change", C.dim));
  return lines;
}
