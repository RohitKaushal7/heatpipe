import { C, faded, heat } from "./colors.ts";
import { drawFolder, folderWidth } from "./folder.ts";
import { drawFoot, EDGE } from "./frame.ts";
import { type Command, gist } from "./past.ts";
import { bar, brief, cut, dayName, fit, monthOf, type Sheet, spell, weekday, widthOf } from "./sheet.ts";
import type { Spot, View } from "./view.ts";
import type { HistoryView } from "./views.ts";

// The last 7 or 30 days. Each day is one column, from its date down through its busy hours and its cost to how long each command
// took on it, on a ground that breaks between the three.

const TOP = 5;
const dollars = (n: number) => `$${n.toFixed(2)}`;

type Shape = {
  /** Where the days begin, and how many letters each is wide. */
  x: number;
  wide: number;
  /** A little air on both sides of a day. */
  pad: number;
  /** Hours to a line. */
  each: 2 | 4;
  hours: number;
  cost: number;
  commands: number;
  sentences: number;
  isNarrow: boolean;
};
/** What there is room for. The sentences go first, all but one, then the last of the commands. */
function shapeOf(s: Sheet, h: HistoryView): Shape {
  const isNarrow = s.width < 100;
  const x = isNarrow ? 24 : 30;
  const numbers = isNarrow ? 14 : 27;
  const wide = Math.max(1, Math.floor((s.width - EDGE - numbers - x) / h.range));
  const rows = s.height - 3 - TOP;
  const [n, k] = [Math.max(1, h.commands.length), h.sentences.length];
  const hours = (each: 2 | 4) => (24 - h.firstHour) / each;
  // The dates, a blank line, the commands' names of columns, and a blank line before the sentences.
  const need = (each: 2 | 4, cost: number, commands: number, some: number) =>
    1 + hours(each) + 1 + cost + 1 + commands + (some > 0 ? 1 + some : 0);
  const few = Math.min(1, k);
  const ways: [each: 2 | 4, cost: number, commands: number, sentences: number][] = [
    [2, 4, n, k],
    [4, 4, n, k],
    ...Array.from({ length: Math.max(0, k - 1) }, (_, i): [4, 4, number, number] => [4, 4, n, k - 1 - i]),
    [4, 3, n, few],
    [4, 3, Math.min(n, 4), few],
    [4, 3, Math.min(n, 3), few],
    [4, 3, Math.min(n, 3), 0],
  ];
  const [each, cost, commands, sentences] = ways.find((way) => need(...way) <= rows) ?? ways.at(-1)!;
  const spare = Math.max(0, rows - need(each, cost, commands, sentences));
  return {
    ...{ x, wide, pad: wide >= 4 ? 1 : 0, each, hours: hours(each), commands, sentences, isNarrow },
    cost: Math.min(9, cost + spare),
  };
}
const ease = (x: number) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3;

export function drawHistory(s: Sheet, v: View, h: HistoryView, now: number): Spot[] {
  for (const [i, range] of [7, 30].entries())
    s.text(`${range} days`, EDGE + i * 9, 3, range === h.range ? C.ink : C.dim, { bold: range === h.range });
  if (h.since === null) {
    s.text("Nothing has run yet. This fills up after a day of work.", EDGE, TOP + 1, C.soft);
    drawFoot(s, v, [["tab", "next screen"], ["q", "quit"]], now); // biome-ignore format: a line of keys
    return [];
  }
  const shape = shapeOf(s, h);
  const chosen = h.days.findIndex((d) => d.at === v.day);
  const costAt = TOP + 1 + shape.hours + 1;
  const commandsAt = costAt + shape.cost + 1;
  const end = commandsAt + shape.commands;
  const pen: Pen = { s, h, shape, chosen, grounds: groundsOf(h), sinceOpen: now - v.openedAt };

  drawSum(pen, now);
  for (const [i, ground] of pen.grounds.entries()) {
    // The ground breaks between the parts: the same day, another question.
    const x = columnOf(pen, i);
    s.ground(x, TOP, shape.wide, 1 + shape.hours, ground);
    s.ground(x, costAt, shape.wide, shape.cost, ground);
    s.ground(x, commandsAt, shape.wide, shape.commands, ground);
  }
  drawDates(pen);
  drawHours(pen, TOP + 1);
  drawCost(pen, costAt);
  const rows = drawCommands(pen, v, commandsAt);
  for (const [i, x] of h.sentences.slice(0, shape.sentences).entries()) {
    const y = end + 1 + i;
    s.text("●", EDGE, y, heat(Math.min(0.95, 0.35 + 0.6 * x.weight)));
    const lead = cut(x.lead, s.width - 2 * EDGE - 2);
    s.text(lead, EDGE + 2, y, C.ink, { bold: true });
    const at = EDGE + 2 + widthOf(lead) + 2;
    s.text(cut(x.rest, s.width - EDGE - at), at, y, C.soft);
  }
  const isChosen = v.day !== null || v.command !== null;
  drawFoot(
    s,
    v,
    [
      ["←→", "one day"],
      ["↑↓", "one command"],
      ["r", h.range === 7 ? "30 days" : "7 days"],
      ...(isChosen ? [["esc", "everything"] as [string, string]] : []),
      ["tab", "next screen"],
      ["q", "quit"],
    ],
    now,
  );
  const days = h.days.map(
    (d, i): Spot => ({ x: columnOf(pen, i), y: TOP, w: shape.wide, h: end - TOP, is: { day: d.at } }),
  );
  return [...rows, ...days];
}

type Pen = {
  s: Sheet;
  h: HistoryView;
  shape: Shape;
  /** Which day is chosen, or -1. */
  chosen: number;
  grounds: string[];
  /** For how long the screen has been open, in ms. */
  sinceOpen: number;
};
const columnOf = ({ shape }: Pen, day: number) => shape.x + day * shape.wide;
/** Another day is chosen. */
const isAway = ({ chosen }: Pen, day: number) => chosen >= 0 && chosen !== day;
const isMonday = (at: number) => new Date(at).getDay() === 1;

/** Two grounds that take turns, by day, or by week where there are many days. */
function groundsOf(h: HistoryView): string[] {
  let turn = 0;
  return h.days.map((d, i) => {
    if (i > 0 && (h.range === 7 || isMonday(d.at))) turn = 1 - turn;
    return turn === 0 ? C.groundA : C.groundB;
  });
}

type Costs = Pick<HistoryView["days"][number], "running" | "idle" | "starting" | "image">;
const sumOf = (d: Costs) => d.running + d.idle + d.starting + d.image;
/** What the days that are shown come to, or the chosen one. */
function drawSum(pen: Pen, now: number): void {
  const { s, h, chosen } = pen;
  const x = EDGE + 21;
  const day = h.days[chosen]?.at;
  const isToday = day !== undefined && now - day < 86_400_000 && new Date(now).getDate() === new Date(day).getDate();
  const who = day === undefined ? "" : isToday ? "Today: " : `${dayName(day).replace(/ +/, " ")} ${monthOf(day)}: `;
  s.text(who, x, 3, C.ink, { bold: true });
  const { runs, work, starts } = h.sum;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  // The same as on Now: the CPU time, as of one core, and how long all of the laptop's would have been busy with that.
  const spared = `load spared ${brief(work)} (${brief(work / h.cores)}`;
  const parts = (load: string) => [count(runs, "run"), load, count(starts, "cold start"), dollars(sumOf(h.sum))];
  let text = parts(`${spared} on the laptop's ${h.cores} cores)`).join(", ");
  // In a small window the least telling goes first.
  const short = parts(`${spared})`);
  const room = s.width - EDGE - x - who.length;
  for (; widthOf(text) > room && short.length > 1; short.splice(-2, 1)) text = short.join(", ");
  if (day !== undefined && day < h.since!) text = "nothing was recorded on that day";
  s.text(cut(text, room), x + who.length, 3, C.soft);
}

function drawDates(pen: Pen): void {
  const { s, h, shape, chosen } = pen;
  let free = 0;
  for (const [i, { at }] of h.days.entries()) {
    const x = columnOf(pen, i);
    const [isLast, isOn] = [i === h.days.length - 1, i === chosen];
    let label = "";
    if (h.range === 7) label = shape.wide < 7 ? (isLast ? "now" : weekday(at)) : isLast ? "Today" : dayName(at);
    else if (isOn || i === 0 || isMonday(at)) {
      const date = new Date(at).getDate();
      label = i === 0 || date <= 7 ? `${date} ${monthOf(at)}` : `${date}`;
    }
    const from = x + (h.range === 7 ? shape.pad : 0);
    // (a date that has no room before the next one, or before the chosen one, isn't written)
    const next = h.days.findIndex((d, k) => k > i && (k === chosen || isMonday(d.at)));
    const room = h.range === 7 ? shape.wide : (next < 0 ? h.range - i : next - i) * shape.wide;
    if (!label || from < free || (!isOn && label.length >= room + (h.range === 7 ? 1 : 0))) continue;
    const ink = isOn || (isLast && chosen < 0) ? C.ink : isAway(pen, i) ? C.dim : C.soft;
    s.text(label, from, TOP, ink, { bold: isOn });
    free = from + label.length + (h.range === 7 ? 0 : 1);
  }
}

/** How much was going on in each hour: two to a letter, or four in a small window. */
function drawHours(pen: Pen, y: number): void {
  const { s, h, shape, grounds } = pen;
  s.text("Busy hours", EDGE, y, C.ink, { bold: true });
  if (shape.hours > 1) {
    s.text("little", EDGE, y + 1, C.dim);
    for (let i = 0; i < 5; i++) s.text("▄", EDGE + 7 + i, y + 1, heat(0.24 + i * 0.15));
    s.text("much", EDGE + 13, y + 1, C.dim);
  }
  const half = shape.each / 2;
  /** Core-seconds in an hour, on average over those that share half a letter. */
  const at = (day: number, hour: number) => {
    let sum = 0;
    for (let k = 0; k < half; k++) sum += h.hours[day]![hour + k] ?? 0;
    return sum / half;
  };
  // Hot is the busiest there was, or a core for the whole hour if it was never busier.
  const most = Math.max(3600, ...h.hours.flat());
  // When it opens it comes in hot, and cools down to what it was.
  const glow = (1 - ease(pen.sinceOpen / 700)) ** 2;
  const warmth = (day: number, hour: number) => {
    const load = at(day, hour);
    const v = load > 0 ? 0.24 + 0.72 * Math.min(1, load / most) ** 0.6 : 0;
    const shown = isAway(pen, day) && v > 0 ? faded(v) : v;
    return shown + (0.95 - shown) * glow;
  };
  for (let row = 0; row < shape.hours; row++) {
    const hour = h.firstHour + row * shape.each;
    const isMarked = hour % 4 === 0;
    // (in a narrow window the second line's place is taken by the legend)
    if (isMarked && !(row === 1 && shape.isNarrow))
      s.right(`${String(hour).padStart(2, "0")}:00`, shape.x - 2, y + row, C.dim);
    for (const [day, ground] of grounds.entries()) {
      const x = columnOf(pen, day);
      const [a, b] = [warmth(day, hour), warmth(day, hour + half)];
      if (a < 0.03 && b < 0.03) {
        if (isMarked) s.text("▔".repeat(shape.wide), x, y + row, C.hairline);
        continue;
      }
      const color = (v: number) => (v < 0.03 ? ground : heat(v));
      const wide = shape.wide - 2 * shape.pad;
      s.text("▀".repeat(wide), x + shape.pad, y + row, color(a), { bg: color(b) });
    }
  }
}

/** What each day cost, and on what. The first line has the sums: of all that is shown, and above each day its own. */
function drawCost(pen: Pen, y: number): void {
  const { s, h, shape, grounds } = pen;
  s.text("Cost", EDGE, y, C.ink, { bold: true });
  const kinds = ["running", "idle", "starting", "image"] as const;
  const tint = { running: heat(0.68), idle: C.idle, starting: C.cold, image: C.dim };
  const pale = { running: heat(faded(0.68)), idle: C.chosen, starting: C.hairline, image: C.hairline };
  const most = Math.max(...h.days.map(sumOf));
  const isKnown = most > 0 && (pen.chosen < 0 || h.days[pen.chosen]!.at >= h.since!);
  const { ms } = h.sum;
  const hasTimes = isKnown && !shape.isNarrow;
  s.right(isKnown ? dollars(sumOf(h.sum)) : "–", EDGE + 17, y, C.ink, { bold: true });
  if (hasTimes) s.right(brief(ms.running + ms.idle + ms.starting), EDGE + 24, y, C.soft, { bold: true });
  // From the top: as they lie on one another. (in a small window without the thinnest)
  for (const [i, kind] of kinds
    .slice(0, shape.cost - 1)
    .toReversed()
    .entries()) {
    s.text("■", EDGE, y + 1 + i, tint[kind]);
    s.text(kind, EDGE + 2, y + 1 + i, C.soft);
    s.right(isKnown ? dollars(h.sum[kind]) : "–", EDGE + 17, y + 1 + i, C.ink);
    if (hasTimes && kind !== "image" && ms[kind] > 0) s.right(brief(ms[kind]), EDGE + 24, y + 1 + i, C.soft);
  }
  if (most <= 0) return;
  drawDayCosts(pen, y);
  const tall = shape.cost - 1;
  const grown = ease(pen.sinceOpen / 800);
  const wide = shape.wide - 2 * shape.pad;
  for (const [i, d] of h.days.entries()) {
    const colors = isAway(pen, i) ? pale : tint;
    let sum = 0;
    const tops = kinds.map((kind) => {
      sum += d[kind];
      return (sum / most) * tall * 8 * grown;
    });
    // (a day that cost next to nothing is seen all the same)
    if (sum > 0) tops[3] = Math.max(1, tops[3]!);
    for (let q = 0; q < tall; q++) {
      const which = tops.findIndex((t) => t > q * 8 + 0.5);
      if (which < 0) break;
      const part = Math.min(8, Math.max(1, Math.round(tops[which]! - q * 8)));
      const above = tops.findIndex((t, k) => k > which && t > q * 8 + part + 0.5);
      const bg = part < 8 && above >= 0 ? colors[kinds[above]!] : grounds[i]!;
      s.text(bar(part / 8).repeat(wide), columnOf(pen, i) + shape.pad, y + shape.cost - 1 - q, colors[kinds[which]!], {
        bg,
      });
    }
  }
}

/** Each day's sum above it. Where days are narrow, only the chosen one's, and that of the day that cost most, which all are measured
 * against. */
function drawDayCosts(pen: Pen, y: number): void {
  const { s, h, shape, chosen } = pen;
  const costs = h.days.map(sumOf);
  const all = [...costs.keys()].filter((i) => costs[i]! >= 0.005);
  const isWide = shape.wide - shape.pad > Math.max(...costs.map((c) => dollars(c).length));
  const top = costs.indexOf(Math.max(...costs));
  const end = shape.x + h.range * shape.wide;
  let taken = null as { from: number; to: number } | null;
  for (const i of isWide ? all : [...new Set([chosen, top])].filter((i) => all.includes(i))) {
    const text = dollars(costs[i]!);
    const middle = columnOf(pen, i) + Math.floor((shape.wide - text.length) / 2);
    const x = isWide ? columnOf(pen, i) + shape.pad : Math.max(shape.x, Math.min(end - text.length, middle));
    if (!isWide && taken && x <= taken.to && x + text.length >= taken.from) continue;
    taken = { from: x, to: x + text.length };
    s.text(text, x, y, i === chosen ? C.ink : isAway(pen, i) ? C.dim : C.soft, { bold: i === chosen });
  }
}

/** The heaviest commands, each with how long it took on each day, against how long it usually takes. */
function drawCommands(pen: Pen, v: View, y: number): Spot[] {
  const { s, h, shape } = pen;
  const after = shape.x + shape.wide * h.range;
  const ends = shape.isNarrow ? { typical: after + 8, trend: after + 14 } : { runs: after + 6, typical: after + 15, trend: after + 21, failed: after + 28 }; // biome-ignore format: a table
  s.text("Commands", EDGE, y - 1, C.ink, { bold: true });
  for (const [name, x] of Object.entries(ends)) s.right(name, x, y - 1, C.dim);
  const edge = Math.max(...Object.values(ends));
  const isAny = h.commands.some((c) => c.key === v.command);
  const shown = h.commands.slice(0, shape.commands);
  const room = shape.x - EDGE - 2;
  const folders = folderWidth(shown, room);
  return shown.map((c, i) => {
    const row = y + i;
    const isOn = c.key === v.command;
    const isBack = isAny && !isOn;
    if (isOn) {
      s.ground(EDGE, row, shape.x - EDGE - 1, 1, C.chosen);
      s.ground(after, row, edge + 1 - after, 1, C.chosen);
      s.text("›", 2, row, heat(0.72), { bold: true });
    }
    const its = folders > 0 ? folders + 2 : 0;
    s.text(fit(gist(c.text), room - its), EDGE, row, isBack ? C.dim : C.ink, { bold: isOn });
    drawFolder(s, c.folder, { x: EDGE + room - folders, y: row, width: folders, dim: isOn ? C.soft : C.dim });
    const usual = usualOf(c);
    for (const [day, took] of c.daily.entries()) {
      if (took === null || usual === null) continue;
      // Half high is as always.
      const high = Math.max(1, Math.min(8, Math.round((took / usual - 0.45) * 7)));
      const v = 0.26 + high * 0.075;
      const color = heat(isBack || isAway(pen, day) ? faded(v) : v);
      s.text(bar(high / 8).repeat(shape.wide - 2 * shape.pad), columnOf(pen, day) + shape.pad, row, color);
    }
    const ink = isBack ? C.dim : C.soft;
    const { runs, typical, failed } = c;
    if (ends.runs && runs > 0) s.right(`${runs}`, ends.runs, row, ink);
    if (typical !== null) s.right(spell(typical, true), ends.typical, row, ink);
    if (c.trend !== null && Math.abs(c.trend) >= 0.08) {
      const text = `${c.trend > 0 ? "+" : "−"}${Math.round(Math.abs(c.trend) * 100)}%`;
      s.right(text, ends.trend, row, isBack ? C.dim : c.trend > 0 ? C.bad : C.good);
    }
    if (ends.failed && runs > 0) {
      const share = failed / runs;
      s.right(`${Math.round(share * 100)}%`, ends.failed, row, isBack ? C.dim : share > 0.1 ? C.bad : C.soft);
    }
    return { x: 2, y: row, w: edge + 1 - 2, h: 1, is: { command: c.key } };
  });
}
/** How long a command took on a usual day. */
function usualOf(c: Command): number | null {
  const known = c.daily.filter((d) => d !== null).toSorted((a, b) => a - b);
  return known[Math.floor(known.length / 2)] ?? null;
}
