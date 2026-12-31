import { IMAGE_PRICE } from "../laptop/db.ts";
import { GOING } from "../laptop/messages.ts";
import { C, faded, heat } from "./colors.ts";
import { drawFolder, folderWidth } from "./folder.ts";
import { drawFoot, EDGE } from "./frame.ts";
import { about, dayStarts, gist, median, projectName, took } from "./past.ts";
import { bar, clean, cut, dayName, fit, hhmm, type Sheet, spell, weekday, widthOf } from "./sheet.ts";
import type { Spot, View } from "./view.ts";
import type { MachineRow, MachinesView } from "./views.ts";

// Every machine there was: what is up, then what is gone, by day. Each one's life is a line, all on one scale; below, the chosen
// one's runs, and how long cold starts took.

const MINUTE = 60_000;
const GB = 2 ** 30;
/** An account has a line at the top, up to so many of them: in a small window the list needs the room more. */
const linesFor = (s: Sheet, m: MachinesView) => Math.max(1, Math.min(m.accounts.length, s.height < 38 ? 2 : 5));

type Columns = {
  /** Where the name, the account, the size and the line begin, and how wide the account and the line are. With one account that has no
   * width. */
  name: number;
  account: number;
  whose: number;
  size: number;
  line: number;
  wide: number;
  isShort: boolean;
  /** Where "ready in", "up for", "runs" and "cost" end. */
  ends: [number, number, number, number];
};
/** One of the person's own is told by its name. */
const whoseOf = (m: MachineRow): string => (m.own ? "" : m.account);
function columns(s: Sheet, rows: MachineRow[], several: boolean): Columns {
  const right = s.width - EDGE;
  const isNarrow = s.width < 100;
  // (what every name begins with goes before the account does)
  const isShort = isNarrow || (several && s.width < 140);
  const ends: Columns["ends"] = [right - 26, right - 16, right - 8, right];
  const longest = (of: (m: MachineRow) => string) => Math.max(0, ...rows.map((m) => widthOf(of(m))));
  const sizes = isNarrow
    ? 5
    : Math.min(
        8,
        Math.max(
          5,
          longest((m) => m.size),
        ),
      );
  const [account, gap] = [isShort ? 28 : 37, isNarrow ? 1 : 2];
  const room = Math.min(isNarrow ? 8 : 14, ends[0] - 9 - account - gap - sizes - 1);
  const whose = several ? Math.max(0, Math.min(room, longest(whoseOf))) : 0;
  const size = account + (whose > 0 ? whose + gap : 0);
  const line = size + sizes + 1;
  return { name: 19, account, whose, size, line, wide: Math.max(0, ends[0] - 9 - line), isShort, ends };
}
/** The steps an axis of time may have, in minutes. */
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10_080];
type Tick = { x: number; label: string };
/** Where the time a machine was up is told by, from nought on, in steps that leave some room between the numbers. The first one says
 * what they are: minutes or hours. */
function ticksOf(c: Columns, longest: number): Tick[] {
  const each = longest / c.wide; // (ms to a letter)
  const step = STEPS.find((n) => (n * MINUTE) / each >= 6);
  if (c.wide < 8 || !step) return [];
  const [per, unit] = step < 60 ? [1, " min"] : [60, " h"];
  const all: Tick[] = [];
  for (let n = 0; n * MINUTE <= longest; n += step) {
    const at = Math.round((n * MINUTE) / each);
    const label = n === 0 ? `0${unit}` : `${n / per}`;
    if (at + label.length > c.wide - 1) break;
    all.push({ x: c.line + at, label });
  }
  return all.length < 2 ? [] : all;
}
/** The part of a list that is shown, with the chosen one in it and the one after that. */
function part<T>(list: T[], chosen: number, room: number): [T, number][] {
  const from = Math.max(0, Math.min(chosen - room + Math.min(2, room), list.length - room));
  return list.map((x, i): [T, number] => [x, i]).slice(from, from + Math.max(0, room));
}
const ease = (x: number) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3;

/** Nobody noted when one from before heatpipe did was ready: it isn't starting for all that. */
const isStarting = (m: MachineRow) => m.live && !m.own && m.readyAt === null && m.startingMs !== null;

/** `isOld`: the daemon doesn't answer, so nothing here is known to be so now. */
export function drawMachines(s: Sheet, v: View, m: MachinesView, now: number, isOld = false): Spot[] {
  const all = [...m.up, ...m.gone];
  const top = 5 + linesFor(s, m);
  drawLead(s, m, now);
  if (all.length === 0) {
    s.text("No machine yet. The first heavy command starts one.", EDGE, top, C.soft);
    drawFoot(s, v, [["tab", "next screen"], ["q", "quit"]], now); // biome-ignore format: a line of keys
    return [];
  }
  const c = columns(s, all, m.several);
  const chosen = all.find((x) => x.name === v.machine) ?? all[0]!;
  // (in a small window a second account's line comes out of the details, and not out of the list)
  const lower = s.height >= 38 ? 12 : (s.height >= 29 ? 9 : 7) - (top - 6);
  const bottom = s.height - 3 - lower; // (where the details begin)
  const room = bottom - 1 - (top + 1);
  const upRoom = m.gone.length > 0 ? Math.min(m.up.length, Math.max(1, room - 4)) : room;
  const up = part(m.up, m.up.indexOf(chosen), upRoom);
  const goneAt = top + (up.length > 0 ? up.length + 2 : 0);
  const gone = part(m.gone, m.gone.indexOf(chosen), bottom - 1 - (goneAt + 1));

  const seen = [...up, ...gone].map(([x]) => x);
  const longest = Math.max(MINUTE, ...seen.filter((x) => !x.own).map((x) => (x.goneAt ?? now) - x.madeAt));
  const grown = ease((now - v.openedAt) / 700);
  const ticks = ticksOf(c, longest);
  const row = (x: MachineRow, y: number, ground: string | null, day: string) => {
    if (ground) s.ground(EDGE, y, s.width - EDGE - EDGE + 1, 1, ground);
    drawRow(s, c, x, y, { isOn: x === chosen, day, longest, ticks, grown, now, isOld });
  };
  const places = new Map<string, number>();
  if (up.length > 0) {
    drawTitle(s, c, up.length < m.up.length ? `Up, ${up.length} of ${m.up.length}` : "Up", top, ticks);
    for (const [i, [x]] of up.entries()) {
      row(x, top + 1 + i, x === chosen ? C.chosen : null, "");
      places.set(x.name, top + 1 + i);
    }
  }
  if (gone.length > 0) {
    drawTitle(s, c, "Gone", goneAt, up.length === 0 ? ticks : null);
    const dayOf = (at: number) => new Date(at).setHours(0, 0, 0, 0);
    const today = dayOf(now);
    // (which of the two grounds a day has doesn't change while one goes down the list)
    const days = [...new Set(m.gone.map((x) => dayOf(x.madeAt)))];
    for (const [i, [x]] of gone.entries()) {
      const day = dayOf(x.madeAt);
      const isFirst = i === 0 || dayOf(gone[i - 1]![0].madeAt) !== day;
      const ground = x === chosen ? C.chosen : days.indexOf(day) % 2 === 0 ? C.groundA : C.groundB;
      row(x, goneAt + 1 + i, ground, isFirst ? (day === today ? "Today" : dayName(day)) : "");
      places.set(x.name, goneAt + 1 + i);
    }
  }

  const hasChart = s.width >= 110;
  const half = hasChart ? EDGE + Math.floor((s.width - 2 * EDGE) * 0.49) : s.width - EDGE;
  const whose = m.several ? whoseOf(chosen) : "";
  drawDetails(s, chosen, { y: bottom, foot: s.height - 3, half }, now, isOld, whose);
  if (hasChart) drawStarts(s, m.starts, { x: half + 7, y: bottom, foot: s.height - 3 });
  drawFoot(
    s,
    v,
    [
      ["↑↓", "choose a machine"],
      ...(goes(chosen) ? [["d", "delete it"] as [string, string]] : []),
      ["tab", "next screen"],
      ["q", "quit"],
    ],
    now,
  );
  return all.map((x) => {
    const y = places.get(x.name);
    const down = goes(x);
    const is = { machine: x.name, ...(down ? { down } : {}) };
    return y === undefined ? { x: 0, y: 0, w: 0, h: 0, is } : { x: 2, y, w: s.width - 6, h: 1, is };
  });
}

/** How many there were, how long they were up and took to start, and what the next one begins with. */
function drawLead(s: Sheet, m: MachinesView, now: number): void {
  const from = dayStarts(now, 7)[0]!;
  const all = [...m.up, ...m.gone].filter((x) => !x.own);
  const week = all.filter((x) => x.madeAt >= from);
  const lead = `${week.length} ${week.length === 1 ? "machine" : "machines"} in 7 days`;
  s.text(lead, EDGE, 3, C.ink, { bold: true });
  const up = median(week.filter((x) => x.goneAt !== null).map((x) => x.goneAt! - x.madeAt));
  const ready = median(m.starts.map((x) => x.ms));
  const typical = [up === null ? "" : `up for ${about(up)}`, ready === null ? "" : `ready in ${about(ready)}`];
  const said = typical.filter(Boolean).join(", ");
  if (said) s.text(`typically ${said}`, EDGE + lead.length + 3, 3, C.soft);

  drawAccounts(s, m, now);
}

const WATCHERS = { on: "watcher: on", off: "no watcher", "not needed": "no watcher needed", broken: "the watcher doesn't work" }; // biome-ignore format: a line
/** What each account keeps for the next machine, and what that costs while nothing runs. A line for each, in columns. */
function drawAccounts(s: Sheet, m: MachinesView, now: number): void {
  const lines = linesFor(s, m);
  const shown = m.accounts.slice(0, m.accounts.length > lines ? lines - 1 : lines);
  const several = m.accounts.length > 1;
  /** The least telling goes first: the price of a GB, then the age. */
  const cells = (a: MachinesView["accounts"][number], room: 0 | 1 | 2): string[] => {
    const { images } = a;
    const name = several ? [cut(clean(a.name), 20)] : [];
    const watcher = a.watcher ? WATCHERS[a.watcher] : "";
    if (!images) return [...name, "no saved image yet", "", watcher];
    const { count, bytes, madeAt } = images;
    const what = `${count === 1 ? "saved image" : `${count} saved images`}: ${(bytes / 1e9).toFixed(1)} GB`;
    const age = count === 1 ? `, ${about(now - madeAt)} old` : `, newest ${about(now - madeAt)} old`;
    const month = `$${((bytes / 1e9) * IMAGE_PRICE).toFixed(2)} a month`;
    const cost = room === 2 ? `$${IMAGE_PRICE} per GB a month (about ${month})` : `about ${month}`;
    return [...name, room > 0 ? what + age : `${(bytes / 1e9).toFixed(1)} GB saved`, cost, watcher];
  };
  const widths = (table: string[][]) =>
    (table[0] ?? []).map((_, i) => Math.max(...table.map((row) => widthOf(row[i]!))));
  const wide = (table: string[][]) => widths(table).reduce((sum, w) => sum + (w > 0 ? w + 3 : 0), -3);
  const tables = ([2, 1, 0] as const).map((room) => shown.map((a) => cells(a, room)));
  const table = tables.find((t) => wide(t) <= s.width - 2 * EDGE) ?? tables.at(-1)!;
  const columns = widths(table);
  for (const [i, row] of table.entries()) {
    let x = EDGE;
    for (const [k, text] of row.entries()) {
      const isBad = k === row.length - 1 && shown[i]!.watcher === "broken";
      const isName = several && k === 0;
      s.text(cut(text, s.width - EDGE - x), x, 4 + i, isBad ? C.bad : isName ? C.soft : C.dim);
      if (columns[k]! > 0) x += columns[k]! + 3;
    }
  }
  const more = m.accounts.length - shown.length;
  if (more > 0) s.text(`and ${more} more accounts, see Config`, EDGE, 4 + shown.length, C.dim);
}

/** A section's name. The first one also names the columns and has the time axis, with what the colours of the lines mean above it. */
function drawTitle(s: Sheet, c: Columns, title: string, y: number, ticks: Tick[] | null): void {
  s.text(title, EDGE, y, C.ink, { bold: true });
  if (!ticks) {
    const from = EDGE + title.length + 2;
    s.text("─".repeat(s.width - EDGE - from), from, y, C.hairline);
    return;
  }
  const legend = [["▄", "starting", C.cold], ["▄", "running", heat(0.68)], ["▁", "idle", C.idle]] as const; // biome-ignore format: a table
  let x = c.line + c.wide - legend.reduce((sum, [, name]) => sum + name.length + 4, -2);
  if (c.wide > 32)
    for (const [mark, name, color] of legend) {
      s.text(mark, x, y - 1, color);
      s.text(name, x + 2, y - 1, C.dim);
      x += name.length + 4;
    }
  for (const t of ticks) s.text(t.label, t.x, y, C.dim);
  for (const [i, name] of ["ready in", "up for", "runs", "cost"].entries()) s.right(name, c.ends[i]!, y, C.dim);
}

type RowOptions = { isOn: boolean; day: string; longest: number; ticks: Tick[]; grown: number; now: number; isOld: boolean }; // biome-ignore format: a line
function drawRow(s: Sheet, c: Columns, m: MachineRow, y: number, o: RowOptions): void {
  const { isOn, now, isOld } = o;
  const strong = isOn || m.live ? C.ink : C.soft;
  const dim = isOn ? C.soft : C.dim; // (dim is hard to read on the ground of what is chosen)
  if (isOn) s.text("›", 2, y, heat(0.72), { bold: true });
  if (m.live) {
    s.text("●", EDGE, y, isStarting(m) ? C.cold : m.busy && !m.leaving ? heat(isOld ? faded(0.7) : 0.7) : C.idle);
    if (!m.own && m.madeAt < new Date(now).setHours(0, 0, 0, 0)) s.text(weekday(m.madeAt), EDGE + 2, y, dim);
  } else s.text(o.day, EDGE, y, C.ink);
  if (!m.own) s.text(hhmm(m.madeAt), 12, y, dim);
  const name = c.isShort || m.own ? m.short : m.name;
  s.text(cut(name, c.account - c.name - 1), c.name, y, strong, { bold: m.live });
  s.text(cut(whoseOf(m), c.whose), c.account, y, dim);
  s.text(cut(m.size, c.line - c.size - 1), c.size, y, dim);
  drawLife(s, c, m, y, o);

  const [ready, up, runs, cost] = c.ends;
  const plain = m.startingMs !== null && m.startingMs > 100_000;
  if (m.own) {
    s.right("free", cost, y, dim);
  } else {
    if (isStarting(m)) s.right("starting", ready, y, C.cold);
    else if (m.readyAt === null) s.right("–", ready, y, dim);
    else s.right(spell(m.startingMs!, true), ready, y, plain ? C.ink : C.cold, { bold: plain });
    s.right(spell((m.goneAt ?? now) - m.madeAt, true), up, y, strong);
    s.right(`$${m.dollars.toFixed(2)}`, cost, y, strong);
  }
  s.right(`${m.runs.length}`, runs, y, strong);
}

/** Its life as a line: starting, then how busy its cores were, and a thin line while nothing ran. A longer one was up for longer;
 * of the person's own it is the last part. */
function drawLife(s: Sheet, c: Columns, m: MachineRow, y: number, o: RowOptions): void {
  if (c.wide < 8) return;
  const each = o.longest / c.wide; // (ms to a letter)
  const end = m.goneAt ?? o.now;
  const begin = m.own ? end - o.longest : m.madeAt;
  const ready = m.startingMs === null ? begin : m.readyAt === null ? end : m.readyAt;
  const cells = Math.min(c.wide, Math.max(2, Math.round(((end - begin) / each) * o.grown)));
  // (from nought there is something in every row)
  for (const t of o.ticks) if (t.x >= c.line + cells && t.x > c.line) s.text("▏", t.x, y, C.hairline);
  const cpus = Math.max(1, m.cpus ?? 1, ...(m.cpus ? [] : m.minutes.map((x) => x.most)));
  let k = 0;
  for (let q = 0; q < cells; q++) {
    const [from, to] = [begin + q * each, begin + (q + 1) * each];
    if (ready > begin && (q === 0 || ready === end || (ready - from) / each > 0.5)) {
      s.text("▄", c.line + q, y, C.cold);
      continue;
    }
    let share = 0;
    if (m.minutes.length > 0) {
      while (k < m.minutes.length && m.minutes[k]!.at + MINUTE <= from) k++;
      let known = 0;
      for (let i = k; i < m.minutes.length && m.minutes[i]!.at < to; i++) {
        const both = Math.min(to, m.minutes[i]!.at + MINUTE) - Math.max(from, m.minutes[i]!.at);
        share += (m.minutes[i]!.cores / cpus) * both;
        known += both;
      }
      share = known > 0 ? share / known : 0;
    } else if (m.runs.some((r) => r.at < to && (r.endedAt ?? o.now) > from)) share = 0.4;
    // (a root, so that a core or two of many can be seen)
    if (share > 0.02) s.text(bar(Math.sqrt(share)), c.line + q, y, heat(0.34 + 0.55 * Math.sqrt(share)));
    else s.text("▁", c.line + q, y, C.idle);
  }
}

/** The question before it is deleted, with what that would end. Null for one that heatpipe doesn't delete: it is gone or about to
 * go, or the person's own. */
function goes(m: MachineRow): string | null {
  if (!m.live || m.own || m.leaving) return null;
  const [first, ...more] = m.runs.filter((r) => r.endedAt === null).toReversed();
  if (!first) return `Delete ${m.name}?`;
  const others = more.length > 0 ? ` and ${more.length} more are` : " is";
  return `Delete ${m.name}? "${cut(clean(gist(first.command)), 40)}"${others} running on it.`;
}

/** What became of a machine, in words. */
function fate(m: MachineRow): string {
  if (m.leaving) return m.leaving === GOING ? `is ${GOING}` : m.leaving;
  if (m.live) return m.own ? "is your own" : isStarting(m) ? "is starting" : "is up";
  const words: Record<string, string> = {
    idle: "deleted when idle",
    "asked to": "deleted by hand",
    "the laptop left": "deleted, laptop was away",
    "the cloud doesn't know it any more": "no longer in the cloud",
    off: "found switched off",
    silent: "stopped answering",
    check: "left behind, then deleted",
  };
  return words[m.why ?? ""] ?? `is gone: ${m.why ?? "no reason was recorded"}`;
}
/** The chosen one: what became of it, the most memory it used, and what ran on it. */
function drawDetails(
  s: Sheet,
  m: MachineRow,
  at: { y: number; foot: number; half: number },
  now: number,
  isOld: boolean,
  whose: string,
): void {
  const { y, foot, half } = at;
  const most = Math.max(0, ...m.minutes.map((x) => x.ram));
  const memory =
    most > 0 ? `${Math.round(most / GB)}${m.memory ? ` of ${Math.round(m.memory / GB)}` : ""} GB at most` : "";
  s.right(memory, half, y, C.memory);
  const end = half - widthOf(memory) - 2;
  const became = clean(fate(m));
  // What became of it matters more than what every name begins with, and than all of the account, which the list has too.
  const isShort = m.own || (whose !== "" && EDGE + widthOf(`${m.name} (${whose}) ${became}`) > end);
  const left = end - EDGE - widthOf(`${m.short} () ${became}`);
  const its = whose ? ` (${cut(whose, isShort ? Math.max(6, left) : 24)})` : "";
  const name = isShort ? m.short : m.name;
  s.text("›", 2, y, heat(0.72), { bold: true });
  s.text(name, EDGE, y, C.ink, { bold: true });
  s.text(its, EDGE + widthOf(name), y, C.dim);
  const from = EDGE + widthOf(name + its) + 1;
  s.text(cut(became, end - from), from, y, C.soft);

  if (m.runs.length === 0) s.text("Nothing has run on it yet.", EDGE, y + 1, C.dim);
  const room = foot - y - 1;
  const shown = m.runs.length > room ? room - 1 : m.runs.length;
  const runs = m.runs.toReversed().slice(0, shown);
  const folders = folderWidth(runs, half - 19 - 13);
  const projects = half - 18 - (folders > 0 ? folders + 2 : 0);
  for (const [i, r] of runs.entries()) {
    const row = y + 1 + i;
    const isOver = r.endedAt !== null;
    const failed = isOver && r.code !== null && r.code !== 0;
    s.text(hhmm(r.at), EDGE, row, C.dim);
    const [mark, color] = !isOver
      ? ["●", heat(isOld ? faded(0.7) : 0.7)]
      : failed
        ? ["✗", C.bad]
        : r.code === null
          ? ["·", C.dim]
          : ["✓", C.good];
    s.text(mark!, 11, row, color!);
    s.text(fit(gist(r.command), projects - 1 - 13), 13, row, isOver ? C.soft : C.ink);
    s.text(fit(projectName(r.project), 9), projects, row, C.dim);
    drawFolder(s, r.folder, { x: projects + 11, y: row, width: folders, dim: C.dim });
    s.right(spell((r.endedAt ?? now) - r.at, true), half, row, isOver ? C.soft : C.ink);
  }
  if (shown < m.runs.length) s.text(`and ${m.runs.length - shown} more`, 13, y + 1 + shown, C.dim);
}

/** How long cold starts took: a heap for the saved image, and one for plain Ubuntu, each named where it is. */
function drawStarts(s: Sheet, starts: MachinesView["starts"], at: { x: number; y: number; foot: number }): void {
  const { x, y, foot } = at;
  const right = s.width - EDGE;
  const title = `${starts.length} cold ${starts.length === 1 ? "start" : "starts"} in 30 days`;
  s.text(title, x, y, C.ink, { bold: true });
  const typical = median(starts.map((b) => b.ms));
  if (typical === null) return;
  if (starts.length < 5) {
    s.text(`typically ${took(typical)}`, x, y + 1, C.soft);
    return;
  }
  const wide = right - x;
  const [low, high] = [Math.min(...starts.map((b) => b.ms)) * 0.8, Math.max(...starts.map((b) => b.ms)) * 1.05];
  const where = (ms: number) => Math.min(wide - 1, Math.floor(((ms - low) / (high - low)) * wide));
  const heap = Array<number>(wide).fill(0);
  for (const b of starts) heap[where(b.ms)]!++;
  // Two lines for the names, then the heaps, and the times beneath them.
  const [top, base] = [y + 3, foot - 2];
  const tall = base - top + 1;
  const most = Math.max(...heap);
  const eighths = heap.map((n) => (n > 0 ? Math.max(1, Math.round(Math.sqrt(n / most) * tall * 8)) : 0));
  for (const [i, n] of eighths.entries())
    for (let q = 0; q * 8 < n; q++) s.text(bar((n - q * 8) / 8), x + i, base - q, C.cold);
  let free = x;
  for (const seconds of [10, 20, 30, 45, 60, 90, 120, 180, 240, 300, 600, 900]) {
    const label = seconds < 60 || seconds === 90 ? `${seconds} s` : `${seconds / 60} min`;
    const place = x + where(seconds * 1000);
    if (seconds * 1000 < low || seconds * 1000 > high || place < free || place + label.length > right) continue;
    s.text(label, place, base + 1, C.dim);
    free = place + label.length + 3;
  }
  const names = [["image", "from the saved image"], ["plain", "from plain Ubuntu"]] as const; // biome-ignore format: a table
  let last = null as { from: number; to: number; row: number } | null;
  for (const [from, name] of names) {
    const ms = median(starts.filter((b) => b.from === from).map((b) => b.ms));
    if (ms === null) continue;
    const text = `${took(ms).replace(/ 0 s$/, "")} ${name}`;
    // Right above its heap, and whatever else stands beneath these letters.
    const at = Math.max(0, Math.min(where(ms), wide - text.length));
    let row = base - Math.ceil(Math.max(...eighths.slice(at, at + text.length)) / 8);
    if (last?.row === row && at < last.to + 2 && last.from < at + text.length + 2) row--;
    s.text(text, x + at, row, from === "image" ? C.cold : C.soft);
    last = { from: at, to: at + text.length, row };
  }
}
