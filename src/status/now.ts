import { nth } from "../laptop/queue.ts";
import { C, faded, heat } from "./colors.ts";
import { checkoutOf, drawFolder, folderWidth, inSeveral, pathOf } from "./folder.ts";
import { askingAgain, drawFoot, EDGE, isLate, isSaid } from "./frame.ts";
import { about, gist } from "./past.ts";
import { bar, clean, cut, fit, memory, plain, type Sheet, spell, widthOf } from "./sheet.ts";
import type { Spot, View } from "./view.ts";
import { type MachineNow, type NowView, type RunNow, shortName } from "./views.ts";

// The laptop, a line to each machine, and what runs on them. A machine heads a group and its commands hang from it; the last
// minutes have one axis for the whole screen, so what is above one another happened together.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const GB = 2 ** 30;
/** What the axis shows, and the steps a machine tells it in. */
const WINDOW = 150 * SECOND;
const STEP = 5 * SECOND;

/** Where the wire leaves the laptop and where it forks, where the groups hang, and where they begin. */
const [OUT, FORK, SPINE, LEFT] = [16, 24, 26, 28];
/** Over so many degrees the laptop stands on a red line. */
const HOT = 70;
/** The widest a machine's cores get. */
const BLOCK = 24;
/** The lines that the finished ones should have, or the output that is open. */
const FINISHED = 5;

type Shape = { head: 1 | 3; gap: number };
/** What can be given up for want of room, one after the other: the space between machines, then their graphs. */
const SHAPES: Shape[] = [
  { head: 3, gap: 2 },
  { head: 3, gap: 1 },
  { head: 1, gap: 1 },
  { head: 1, gap: 0 },
];
/** With a blank line and a title, and the most of it that others make room for. */
const queueLines = (queued: number) => (queued > 0 ? Math.min(6, queued) + 2 : 0);
type Group = { machine: MachineNow; runs: RunNow[]; more: number };
type Columns = { x: number; end: number; right: number; isWide: boolean; hasRam: boolean };
/** The axis from `x` to `end`, and the numbers after it. Too narrow for an axis, the numbers alone say it. */
function columns(s: Sheet, head: 1 | 3): Columns {
  const hasRam = s.width >= 90;
  const right = s.width - EDGE;
  const end = right - (hasRam ? 28 : 19);
  const more = Math.min(40, Math.max(0, Math.floor((s.width - 123) * 0.6)));
  const x = (head === 3 ? 65 : 72) + more;
  return { ...{ end, right, hasRam }, isWide: end - x >= 14, x: end - x >= 14 ? x : end };
}

/** Which shape leaves room for the finished ones, and how many of its commands each machine can show. Where there isn't enough,
 * the finished ones go before a machine does, and a machine before an output that is open. */
function arrange(
  n: NowView,
  o: { top: number; foot: number; isOpen: boolean; queued: number },
): { shape: Shape; groups: Group[]; left: number } {
  const { top, foot, isOpen, queued } = o;
  const all = n.machines.map((machine) => ({
    machine,
    runs: n.runs.filter((r) => r.machine === machine.name && (r.state === "runs" || r.state === "waits") && !r.room),
  }));
  const heads = ({ head, gap }: Shape, k = all.length) => Math.max(0, k * (head + gap) - gap);
  const some = all.reduce((sum, g) => sum + Math.min(8, g.runs.length), 0);
  // (a blank line, a title, and the finished ones)
  const good = SHAPES.find((shape) => top + heads(shape) + some + queueLines(queued) + 2 + FINISHED <= foot);
  const shape = good ?? SHAPES.at(-1)!;
  /** What the first k machines take, each with a line for its commands, and the line that says how many more there are. */
  const base = (k: number) => heads(shape, k) + (k < all.length ? 1 : 0);
  const least = (k: number) => base(k) + all.slice(0, k).filter((g) => g.runs.length > 0).length;
  // The queue has a few lines if that costs no command that runs its own.
  const every = heads(SHAPES.at(-1)!) + all.reduce((sum, g) => sum + g.runs.length, 0);
  const few = queueLines(Math.min(2, queued));
  const till =
    top + every + few + (isOpen ? 2 + FINISHED : 0) <= foot ? foot - (good ? queueLines(queued) : few) : foot;
  const rooms = [till - top - 2 - (good || isOpen ? FINISHED : 1), ...(isOpen ? [] : [till - top])];
  const room = rooms.find((lines) => least(all.length) <= lines) ?? rooms.at(-1)!;
  let machines = all.length;
  while (machines > 1 && least(machines) > room) machines--;
  const shown = all.slice(0, machines);
  let most = Math.max(1, ...shown.map((g) => g.runs.length));
  const taken = () => shown.reduce((sum, g) => sum + Math.min(most, g.runs.length), 0);
  while (most > 1 && base(machines) + taken() > room) most--;
  const groups = shown.map(({ machine, runs }): Group => {
    // (the last line says how many there are more)
    const fits = runs.length <= most ? runs.length : most - 1;
    return { machine, runs: runs.slice(0, fits), more: runs.length - fits };
  });
  return { shape, groups, left: all.length - machines };
}

const hash = (n: number) => {
  const s = Math.sin(n * 127.1) * 43758.5453;
  return s - Math.floor(s);
};
/** Something that goes up and down, the same each time for the same x. */
function noise(x: number, seed: number): number {
  const [i, f] = [Math.floor(x), x - Math.floor(x)];
  const u = f * f * (3 - 2 * f);
  return hash(i + seed * 57.3) * (1 - u) + hash(i + 1 + seed * 57.3) * u;
}
/** How bright a spot of the wire is, so far from the laptop: the more its machine does, the more goes through, and a run that is
 * sent goes along it as a bright spot, in 0.9 s. */
function light(far: number, share: number, sent: number[], now: number): number {
  const t = (now % (100 * MINUTE)) / SECOND;
  let v = share > 0.01 ? 0.2 + 0.68 * Math.min(1, 0.25 + share) * noise(far * 0.42 - t * 7, 2) ** 1.5 : 0;
  for (const at of sent) v = Math.max(v, 0.95 * Math.exp(-(((far - ((now - at) / SECOND) * 26) / 1.6) ** 2)));
  return v;
}

const used = (m: MachineNow) => m.load?.cores.reduce((a, b) => a + b, 0) ?? 0;
const share = (m: MachineNow) => (m.load && m.cpus > 0 ? used(m) / m.cpus : 0);
const gigabytes = (bytes: number) => Math.round(bytes / GB);

export function drawNow(s: Sheet, v: View, n: NowView, output: string[] | null, now: number): Spot[] {
  const isOld = isLate(n, now);
  const spots: Spot[] = [];
  const foot = s.height - 3;
  const top = drawLead(s, n, isOld, now);
  const chosen = n.runs.find((r) => r.id === v.run) ?? null;
  const queue = n.runs.filter((r) => r.room);
  const isOpen = v.open && chosen !== null;
  const { shape, groups, left } = arrange(n, { top, foot, isOpen, queued: queue.length });
  const c = columns(s, shape.head);
  const lit = chosen?.state === "runs" ? chosen : null;
  const pen: Pen = {
    s,
    c,
    now,
    isOld,
    lit,
    chosen: chosen?.id ?? null,
    spots,
    biggest: 0,
    several: n.several,
    checkouts: new Set(),
    lists: listsOf(c, []),
  };
  pen.biggest = Math.max(1, ...groups.map((g) => g.machine.cpus));
  const going = [...groups.flatMap((g) => g.runs), ...queue];
  const over = n.runs.filter((r) => r.state === "over" || r.state === "held");
  const lines = Math.max(0, foot - top - groups.length * shape.head - going.length); // (at most so many of those that are over)
  const all = [...going, ...(isOpen ? [] : over.slice(0, lines))];
  pen.checkouts = inSeveral(all);
  pen.lists = listsOf(c, all);

  if (c.isWide && groups.length > 0) {
    s.right("now", c.end, top - 1, C.dim);
    let free = c.end - "now".length - 1;
    for (const [text, ago] of [
      ["1 min", MINUTE],
      ["2 min", 2 * MINUTE],
    ] as const) {
      const x = spotOf(c, ago);
      if (x + text.length > free) continue; // (in a narrow window they would run into each other)
      s.text(text, x, top - 1, C.dim);
      free = x - 1;
    }
  }
  const heads: number[] = [];
  let y = top;
  for (const [i, g] of groups.entries()) {
    heads.push(y);
    const rows = g.runs.length + (g.more > 0 ? 1 : 0);
    const last = y + shape.head + rows - 1;
    if (shape.head === 3) drawMachine(pen, g.machine, y);
    else drawLine(pen, g.machine, y);
    for (const [k, r] of g.runs.entries()) drawRun(pen, r, g.machine, y + shape.head + k, LEFT);
    if (g.more > 0) s.text(`and ${g.more} more`, LEFT + 2, last, C.dim);
    for (let q = y + 1; q <= last; q++)
      if (!g.runs.some((r, k) => r.id === pen.chosen && y + shape.head + k === q))
        s.text(q === last ? "╰" : "│", SPINE, q, C.spine);
    y = last + 1;
    if (i < groups.length - 1) for (const end = y + shape.gap; y < end; y++) drawMarks(pen, y, c.x);
  }
  if (left > 0) s.text(`and ${left} more ${left === 1 ? "machine" : "machines"}`, LEFT, y++, C.dim);
  if (groups.length === 0) y = drawNothing(s, n, top);

  const under = drawLaptop(pen, n, groups, heads, { top, foot: foot - queueLines(queue.length), below: y });
  const below = drawQueue(pen, queue, { y: Math.max(y + 1, under + 1), foot, isOpen });
  drawBelow(pen, n, { v, output, chosen, y: below, foot });
  drawEnd(s, v, n, now);
  return spots;
}

type Pen = {
  s: Sheet;
  c: Columns;
  now: number;
  isOld: boolean;
  /** The chosen run, if it runs: its cores keep their heat, and everything else steps back. */
  lit: RunNow | null;
  chosen: string | null;
  spots: Spot[];
  /** The cores of the largest machine. */
  biggest: number;
  several: boolean;
  /** The projects of which commands from several checkouts are on the page. */
  checkouts: Set<string>;
  lists: Lists;
};
/** Where the columns after the command begin, the same for what runs, waits and is over. `folders`: how wide theirs is, or 0. */
type Lists = { project: number; folder: number; folders: number; machine: number; when: number };
function listsOf(c: Columns, runs: RunNow[]): Lists {
  const end = c.isWide ? c.x - 2 : c.end - 1;
  // With folders the machine goes beyond the start of the axis, if there is room for it: the times below it are short.
  const isBeyond = c.isWide && c.end - c.x >= 25;
  const [machine, when] = isBeyond ? [c.x, c.x + 11] : [end - 11, c.x];
  const folders = folderWidth(runs, machine - 13 - EDGE - 2);
  if (folders === 0) return { project: end - 21, folder: 0, folders, machine: end - 11, when: c.x };
  const folder = machine - 2 - folders;
  return { project: folder - 11, folder, folders, machine, when };
}
/** Its account, if there are several. One of the person's own is told by its name. */
const whoseOf = (pen: Pen, m: MachineNow) => (pen.several && !m.own ? m.account : null);

/** What runs where, and what needs the person. Gives the line the machines begin at. */
function drawLead(s: Sheet, n: NowView, isOld: boolean, _now: number): number {
  const running = n.runs.filter((r) => r.state === "runs");
  const waiting = n.runs.filter((r) => r.state === "waits").length;
  const on = new Set(running.map((r) => r.machine)).size;
  const count = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
  const lead =
    running.length > 0
      ? `${count(running.length, "run")} on ${count(on, "machine")}`
      : waiting > 0
        ? `${count(waiting, "command")} ${waiting === 1 ? "waits" : "wait"}`
        : "Nothing runs";
  s.text(lead, EDGE, 3, C.ink, { bold: true });
  const starting = n.machines.filter((m) => m.state === "starting").length;
  const more = starting > 0 ? (on > 0 ? `${starting} more starting` : `${count(starting, "machine")} starting`) : "";
  const queued = n.runs.filter((r) => r.room).length;
  const queue = queued > 0 && running.length > 0 ? `${queued} ${queued === 1 ? "waits" : "wait"} for room` : "";
  const said = isOld ? askingAgain(n.heardAt) : [more, queue].filter(Boolean).join("   ");
  const at = EDGE + lead.length + 3;
  if (n.isOff && !isOld) {
    const what = "heatpipe is off";
    s.text(what, at, 3, C.bad, { bold: true });
    const more = "commands run on the laptop";
    s.text(cut(more, s.width - EDGE - at - what.length - 2), at + what.length + 2, 3, C.soft);
  } else s.text(said, at, 3, C.cold);

  const needs = isOld && n.trouble ? [n.trouble, ...n.needs] : n.needs;
  if (needs.length === 0) return 6;
  const room = s.height >= 38 ? 6 : s.height >= 29 ? 4 : 2;
  const shown = needs.length <= room ? needs : needs.slice(0, room - 1);
  const wide = s.width - 2 * EDGE - 2;
  for (const [i, text] of shown.entries()) {
    s.text("!", EDGE, 5 + i, C.bad, { bold: true });
    s.text(cut(clean(text), wide), EDGE + 2, 5 + i, C.bad);
  }
  const rest = needs.length - shown.length;
  if (rest > 0) s.text(`and ${rest} more: heatpipe status | cat`, EDGE + 2, 5 + shown.length, C.bad);
  return 5 + shown.length + (rest > 0 ? 1 : 0) + 2;
}

/** Where on the axis something is that was so long ago. */
const spotOf = (c: Columns, ago: number) => c.end - 1 - Math.round((ago / WINDOW) * (c.end - c.x));
/** The minutes, as thin lines down the whole screen, from x on. */
function drawMarks({ s, c }: Pen, y: number, from: number, isFree: (x: number) => boolean = () => true): void {
  if (!c.isWide) return;
  for (const ago of [MINUTE, 2 * MINUTE]) {
    const x = spotOf(c, ago);
    if (x >= from && isFree(x)) s.text("▏", x, y, C.hairline);
  }
}
/** The last minutes in one line: how much of the whole, from 0 to 1, for each step back. */
function drawStrip(pen: Pen, y: number, at: (steps: number) => number | undefined, tint: (v: number) => string): void {
  const { s, c } = pen;
  if (!c.isWide) return;
  const taken = new Set<number>();
  for (let x = c.x; x < c.end; x++) {
    const ago = ((c.end - 1 - x) / (c.end - c.x)) * WINDOW;
    const v = at(Math.floor(ago / STEP)) ?? 0;
    if (v < 0.004) continue;
    s.text(bar(Math.min(1, v)), x, y, tint(v));
    taken.add(x);
  }
  drawMarks(pen, y, c.x, (x) => !taken.has(x));
}

function stateOf(m: MachineNow, isBusy: boolean, now: number): [text: string, short: string, color: string] {
  const up = m.madeAt === null ? 0 : now - m.madeAt;
  switch (m.state) {
    case "starting":
      return [`starting, ${spell(up)}${m.about ? ` of about ${about(m.about)}` : ""}`, "starting", C.cold];
    case "saving":
      return ["being saved as an image", "saving", C.soft];
    case "leaving":
      return ["being deleted", "leaving", C.soft];
    case "building":
      return ["building a base", "builds", C.soft];
    case "away":
      return m.own ? ["can't be reached", "away", C.bad] : ["doesn't answer", "silent", C.bad];
    case "idle":
      return [`idle, deleted in ${spell((m.goesAt ?? now) - now)}`, "idle", C.soft];
    default:
      return m.own ? [isBusy ? "in use" : "free", "yours", C.soft] : [`up ${spell(up)}`, spell(up, true), C.soft];
  }
}

/** How hot some of a machine's cores are, from `from` up to `to`. Null: nobody knows. */
function heatOf(pen: Pen, m: MachineNow, from: number, to: number): string {
  if (!m.load) return C.hairline;
  const { lit, isOld } = pen;
  const its = m.load.cores.slice(from, Math.max(from + 1, Math.ceil(to)));
  const load = its.length > 0 ? its.reduce((a, b) => a + b, 0) / its.length : 0;
  const isIts =
    lit?.machine === m.name && (!lit.load?.on.length || its.some((_, i) => lit.load!.on.includes(from + i)));
  const v = 0.13 + 0.76 * load;
  return heat(isOld || (lit && !isIts) ? faded(v) : v);
}

/** With its cores in two lines, and the last minutes beside them. */
function drawMachine(pen: Pen, m: MachineNow, y: number): void {
  const { s, c, lit, isOld, now, spots } = pen;
  const isBack = lit !== null && lit.machine !== m.name;
  const name = cut(s.width >= 90 && m.name.startsWith("heatpipe-") ? m.name : m.short, 24);
  const [text, , color] = stateOf(m, share(m) > 0.02, now);
  let x = LEFT;
  const put = (what: string, fg: string, bold = false) => {
    const shown = cut(what, c.right - x);
    s.text(shown, x, y, fg, { bold });
    x += widthOf(shown) + 2;
  };
  put(name, isBack ? C.soft : C.ink, true);
  const whose = whoseOf(pen, m);
  if (whose) put(cut(whose, 24), C.dim);
  if (m.kind && !(whose && s.width < 90)) put(m.kind, C.dim); // (how it is matters more)
  put(text, color);
  drawMarks(pen, y, x - 1);

  const lines = 2;
  const widest = Math.ceil(pen.biggest / lines);
  const pitch = widest * 3 <= BLOCK ? 3 : widest * 2 <= BLOCK ? 2 : 1;
  const per = Math.ceil(m.cpus / lines);
  const cells = m.cpus > 0 ? Math.max(1, Math.round(per * Math.min(1, BLOCK / pitch / widest))) : 0;
  for (let line = 0; line < lines; line++)
    for (let i = 0; i < cells; i++) {
      const at = (cell: number) => (cell / (cells * lines)) * m.cpus;
      const from = Math.floor(at(line * cells + i));
      if (from >= m.cpus) continue;
      const wide = Math.max(1, pitch - 1);
      // (a thin gap at its foot, so that nothing beneath touches it)
      const bg = heatOf(pen, m, from, at(line * cells + i + 1));
      s.text("▂".repeat(wide), LEFT + i * pitch, y + 1 + line, C.page, { bg });
      spots.push({ x: LEFT + i * pitch, y: y + 1 + line, w: wide, h: 1, is: { core: [m.name, from] } });
    }

  if (m.state === "starting") {
    if (c.isWide && m.about && m.madeAt !== null) {
      const done = Math.round(Math.min(1, (now - m.madeAt) / m.about) * (c.end - c.x));
      s.text("━".repeat(done), c.x, y + 1, C.cold);
      s.text("━".repeat(c.end - c.x - done), c.x + done, y + 1, C.hairline);
    } else drawMarks(pen, y + 1, c.x);
    drawMarks(pen, y + 2, c.x);
    return;
  }
  if (!m.load) {
    drawMarks(pen, y + 1, c.x);
    drawMarks(pen, y + 2, c.x);
    if (m.cpus > 0) s.text(`${m.cpus} cores`, c.end + 2, y + 1, C.dim);
    if (m.memory) s.text(`${gigabytes(m.memory)} GB`, c.end + 2, y + 2, C.dim);
    return;
  }
  const { recent, ram, ramOf } = m.load;
  const memory = m.memory ?? ramOf;
  if (c.isWide) {
    s.text("cpu", c.x - 4, y + 1, C.dim);
    s.text("ram", c.x - 4, y + 2, C.dim);
  }
  const at = (steps: number) => recent[recent.length - 1 - steps];
  const step = (v: number) => heat(isBack || isOld ? faded(v) : 0.24 + 0.68 * v);
  drawStrip(pen, y + 1, (k) => (at(k) ? Math.max(0.01, at(k)![0] / m.cpus) : undefined), step);
  drawStrip(
    pen,
    y + 2,
    (k) => at(k) && at(k)![1] / memory,
    (v) => (v > 0.9 ? C.bad : isBack || isOld ? C.spine : C.memory),
  );
  const ink = isBack || isOld ? C.dim : C.ink;
  s.text(`${Math.round(used(m))} of ${m.cpus} cores`, c.end + 2, y + 1, ink, { bold: true });
  const isFull = ram / memory > 0.9;
  s.text(`${gigabytes(ram)} of ${gigabytes(memory)} GB`, c.end + 2, y + 2, isFull ? C.bad : ink, { bold: true });
}

/** In one line, all machines on one scale. */
function drawLine(pen: Pen, m: MachineNow, y: number): void {
  const { s, c, lit, isOld, now, spots } = pen;
  const isBack = lit !== null && lit.machine !== m.name;
  // There is room for its account or its size, and its cores show the size.
  const whose = whoseOf(pen, m);
  const more = pen.several ? Math.max(0, Math.min(6, c.x - 1 - LEFT - 15 - BLOCK)) : 0;
  const at = LEFT + (s.width >= 90 ? 15 + more : 8);
  const isPlain = m.own || !m.kind || s.width < 90;
  const name = cut(m.short, isPlain ? at - LEFT - 1 : 8);
  s.text(name, LEFT, y, isBack ? C.soft : C.ink, { bold: true });
  if (!isPlain) s.text(cut(whose ?? m.kind, at - 1 - LEFT - widthOf(name) - 1), LEFT + widthOf(name) + 1, y, C.dim);
  const each = Math.max(2, pen.biggest / Math.min(BLOCK, c.x - 1 - at)); // (cores to a letter)
  const cells = m.cpus > 0 ? Math.max(1, Math.round(m.cpus / each)) : 0;
  for (let i = 0; i < cells; i++) {
    const [from, middle, to] = [Math.floor(i * each), Math.floor((i + 0.5) * each), (i + 1) * each];
    const second = middle < m.cpus ? heatOf(pen, m, middle, to) : C.page;
    s.text("▌", at + i, y, heatOf(pen, m, from, middle), { bg: second });
    spots.push({ x: at + i, y, w: 1, h: 1, is: { core: [m.name, from] } });
  }
  const [, state, color] = stateOf(m, share(m) > 0.02, now);
  s.right(state, c.right, y, color);
  if (!m.load) {
    drawMarks(pen, y, c.x);
    return;
  }
  const { recent, ram, ramOf } = m.load;
  const memory = m.memory ?? ramOf;
  const step = (v: number) => heat(isBack || isOld ? faded(v) : 0.24 + 0.68 * v);
  drawStrip(pen, y, (k) => (recent.at(-1 - k) ? Math.max(0.01, recent.at(-1 - k)![0] / m.cpus) : undefined), step);
  const ink = isBack || isOld ? C.dim : C.ink;
  s.right(`${Math.round(used(m))} of ${m.cpus}`, c.end + (c.hasRam ? 11 : 10), y, ink);
  const text = `${gigabytes(ram)}/${gigabytes(memory)}`;
  if (c.hasRam) s.right(text.length > 5 ? text : `${text} GB`, c.end + 20, y, ram / memory > 0.9 ? C.bad : C.memory);
}

/** The command, as much of it as there is room for, and `--cpus` if it was given: without that its numbers look
 * as if it was slow. Then its branch, while there are several checkouts of its project. */
function drawCommand(pen: Pen, r: RunNow, o: { x: number; y: number; room: number; ink: string; dim: string }): void {
  const { s } = pen;
  const limit = r.cpus === null ? "" : `--cpus ${r.cpus}`;
  const isTold = o.room >= 50 && r.root && pen.checkouts.has(r.project);
  const branch = isTold ? cut(`on ${checkoutOf(r)}`, Math.min(30, Math.floor(o.room / 3))) : "";
  const after = [limit, branch].filter(Boolean).join("  ");
  const room = o.room - (after ? widthOf(after) + 3 : 0);
  const command = fit(gist(r.command), room).trimEnd();
  s.text(command, o.x, o.y, o.ink);
  s.text(after, o.x + widthOf(command) + 2, o.y, o.dim);
}
/** A command that runs or waits under its machine, or one that is over, from the left edge. */
function drawRun(pen: Pen, r: RunNow, m: MachineNow | null, y: number, from: number): void {
  const { s, c, lit, isOld, now } = pen;
  const { lists: at } = pen;
  const isOn = r.id === pen.chosen;
  const isOver = r.state === "over" || r.state === "held";
  if (isOn) {
    s.ground(from, y, c.right - from, 1, C.chosen);
    s.text("›", from - 2, y, heat(0.72), { bold: true });
  }
  const failed = isOver && r.code !== null && r.code !== 0;
  const [mark, color] =
    r.state === "waits"
      ? ["◌", C.cold]
      : r.state === "runs"
        ? ["●", heat(isOld ? faded(0.6) : 0.62 + 0.2 * Math.sin(now / 250))]
        : failed
          ? ["✗", C.bad]
          : r.code === null
            ? ["·", C.dim]
            : ["✓", C.good];
  s.text(mark, from, y, color);
  const dim = isOn ? C.soft : C.dim; // (dim is hard to read on the ground of what is chosen)

  // From the right: what it uses, and for how long.
  const waits = {
    machine: "waits for the machine",
    base: "waits for the packages",
    way: "on its way",
    room: "waits for room", // (those are in a list of their own)
  }[r.waitsFor ?? "way"];
  let end = c.isWide ? c.x - 2 : c.end - 1;
  if (r.state === "waits") {
    if (c.isWide) {
      s.text(waits, c.x, y, C.cold);
      s.right(spell(now - r.at, true), c.right, y, C.cold);
    } else {
      s.right(waits, c.right, y, C.cold);
      end = Math.min(end, c.right - waits.length - 1);
    }
  } else {
    const took = (r.endedAt ?? now) - r.at;
    const cores = r.load?.cores ?? (r.cpuMs !== null && took > 0 ? r.cpuMs / took : null);
    const ram = r.load?.ram ?? r.ram;
    const said = failed
      ? `exit ${r.code}`
      : isOver && r.code === null
        ? "stopped"
        : cores === null
          ? ""
          : `${cores.toFixed(1)} cores`;
    const ink = failed ? C.bad : isOver || isOld ? C.soft : heat(0.5 + 0.35 * Math.min(1, (cores ?? 0) / 8));
    s.right(said, c.end + (c.hasRam ? 11 : 10), y, ink);
    if (c.hasRam && ram !== null) s.right(memory(ram), c.end + 20, y, C.memory);
    s.right(spell(took, true), c.right, y, isOver && !isOn ? C.soft : C.ink);
    if (isOver && c.isWide) {
      const text = r.state === "held" ? "folder kept" : r.stayed || `${about(now - r.endedAt!)} ago`;
      s.text(cut(clean(text), c.end - at.when), at.when, y, r.state === "held" ? C.ink : dim);
    } else if (!isOver) {
      const { recent = [] } = r.load ?? {};
      const of = (k: number) =>
        recent.at(-1 - k) ? Math.sqrt(recent.at(-1 - k)! / Math.max(1, m?.cpus ?? 1)) : undefined;
      drawStrip(pen, y, of, (v) => heat(isOld ? faded(v) : lit && !isOn ? 0.16 + 0.2 * v : 0.3 + 0.6 * v));
    }
  }
  // From the left: the command, as much of it as there is room for, and its project.
  const start = from + 2;
  const ink = isOver && !isOn ? C.soft : C.ink;
  if (isOver) {
    drawCommand(pen, r, { x: start, y, room: at.project - 1 - start, ink, dim });
    s.text(fit(r.project, 9), at.project, y, dim);
    drawFolder(s, r.folder, { x: at.folder, y, width: at.folders, dim });
    const where = r.stayed !== null ? "on laptop" : `on ${m?.short ?? shortName(r.machine)}`;
    s.text(fit(where, 11), at.machine, y, r.stayed !== null ? C.ink : dim);
  } else {
    if (at.folders > 0 && end === c.x - 2 && at.project - start >= 20) {
      drawCommand(pen, r, { x: start, y, room: at.project - 1 - start, ink, dim });
      s.text(fit(r.project, 9), at.project, y, dim);
      drawFolder(s, r.folder, { x: at.folder, y, width: at.folders, dim });
    } else drawBeside(pen, r, { x: start, y, end, ink, dim });
  }
  pen.spots.push({ x: from - 2, y, w: c.right - from + 2, h: 1, is: runSpot(r) });
}
/** A command that runs, where there is no room for all columns: its folder has the project's place, as that says more. */
function drawBeside(pen: Pen, r: RunNow, o: { x: number; y: number; end: number; ink: string; dim: string }): void {
  const { s } = pen;
  const { x: start, y, end, ink, dim } = o;
  const folders = folderWidth([r], end - start);
  if (folders > 0) {
    drawCommand(pen, r, { x: start, y, room: end - start - folders - 2, ink, dim });
    drawFolder(s, r.folder, { x: end - folders, y, width: folders, dim });
  } else {
    const hasProject = end - start >= 30;
    drawCommand(pen, r, { x: start, y, room: end - start - (hasProject ? 11 : 0), ink, dim });
    if (hasProject) s.right(cut(clean(r.project), 9), end, y, dim);
  }
}
/** What waits for room, in its order, from the left edge. Gives the line after it, and one more. */
function drawQueue(pen: Pen, queue: RunNow[], o: { y: number; foot: number; isOpen: boolean }): number {
  const { s, c, chosen, isOld, lists } = pen;
  const { y, foot, isOpen } = o;
  const free = foot - y - 1 - (isOpen ? 2 + FINISHED : 0);
  if (queue.length === 0 || free < 1) return y;
  // (a few of the finished ones beneath it, if it has some lines itself)
  const rows = Math.min(queue.length, Math.max(Math.min(free, 2), free - 3));
  const shown = queue.slice(0, rows < queue.length ? rows - 1 : rows);
  const needs = c.end + (c.hasRam ? 20 : 10);
  s.text("Waiting for room", EDGE, y, C.ink, { bold: true });
  s.right("needs", needs, y, C.dim);
  s.right("starts", c.right, y, C.dim);
  for (const [i, r] of shown.entries()) {
    const at = y + 1 + i;
    const isOn = r.id === chosen;
    if (isOn) {
      s.ground(EDGE, at, c.right - EDGE, 1, C.chosen);
      s.text("›", EDGE - 2, at, heat(0.72), { bold: true });
    }
    s.text("◌", EDGE, at, C.cold);
    drawCommand(pen, r, { x: EDGE + 2, y: at, room: lists.project - 1 - EDGE - 2, ink: isOld ? C.soft : C.ink, dim: isOn ? C.soft : C.dim }); // biome-ignore format: a line
    s.text(fit(r.project, 9), lists.project, at, isOn ? C.soft : C.dim);
    drawFolder(s, r.folder, { x: lists.folder, y: at, width: lists.folders, dim: isOn ? C.soft : C.dim });
    const why = { memory: "for memory", cpus: "for CPUs", turn: "for its turn" }[r.room!.lacks];
    if (c.isWide) s.text(why, c.x, at, isOn ? C.soft : C.dim);
    s.right(memory(r.room!.needs), needs, at, C.memory);
    if (r.room!.ms !== null) s.right(`~${about(r.room!.ms)}`, c.right, at, isOld ? C.dim : C.soft);
    pen.spots.push({ x: EDGE - 2, y: at, w: c.right - EDGE + 2, h: 1, is: runSpot(r) });
  }
  if (shown.length < queue.length) s.text(`and ${queue.length - shown.length} more`, EDGE + 2, y + rows, C.dim);
  return y + rows + 2;
}
/** A run, and what can be done with it. */
const runSpot = (r: RunNow): Spot["is"] => ({
  run: r.id,
  ...(r.state === "runs" ? { stop: `Stop "${cut(clean(gist(r.command)), 40)}"?` } : {}),
  ...(r.state === "held" ? { shell: true as const } : {}),
});

/** No machine is up. Gives the line after what it says. */
function drawNothing(s: Sheet, n: NowView, y: number): number {
  const isNew = n.runs.length === 0;
  s.text(isNew ? "Nothing has run yet" : "No machine is up", LEFT, y, C.ink, { bold: true });
  s.text(isNew ? "heatpipe run -- pnpm test" : "The next heavy command starts one.", LEFT, y + 1, C.soft);
  return y + 2;
}

/** Time in the fewest letters: "44m", "5.9h", "120h". */
function brief(ms: number): string {
  const [minutes, hours] = [Math.round(ms / MINUTE), ms / (60 * MINUTE)];
  if (minutes < 60) return ms < MINUTE ? "<1m" : `${minutes}m`;
  return hours >= 9.95 ? `${Math.round(hours)}h` : `${hours.toFixed(1)}h`;
}
const ends = { one: "━", first: "┏", last: "┗", between: "┣", past: "┃" };
/** The laptop, and the wire that forks to each machine. Gives the line after the last thing it wrote. */
function drawLaptop(
  pen: Pen,
  n: NowView,
  groups: Group[],
  heads: number[],
  at: { top: number; foot: number; below: number },
): number {
  const { s, now, isOld } = pen;
  const mid = heads[Math.floor((heads.length - 1) / 2)] ?? at.top;
  const lines = ["╭─────────╮", "│         │", "╰─────────╯"];
  for (const [i, line] of lines.entries()) s.text(line, 5, mid - 1 + i, C.dim);
  s.text("▔".repeat(13), 4, mid + 2, n.degrees !== null && n.degrees > HOT ? C.bad : C.dim);
  if (n.degrees !== null) s.text(`${n.degrees}°`, n.degrees > 99 ? 8 : 9, mid, C.ink, { bold: true });
  s.text("this laptop", 5, mid + 3, C.soft);
  let end = mid + 4;
  // What it was spared, if that costs the finished ones no line they need: the CPU time, and how long all its cores would have
  // been busy with that. Each line says one thing, as there is no room for a sentence.
  const spared = Object.entries(n.spared).filter(([, coreMs]) => coreMs >= MINUTE);
  const under = mid + 6 + spared.length;
  if (spared.length > 0 && (under <= at.below || at.foot - (under + 1) > FINISHED)) {
    s.text("Load spared", 5, mid + 5, C.soft);
    const wide = Math.max(...spared.map(([, coreMs]) => brief(coreMs).length));
    for (const [i, [since, coreMs]] of spared.entries()) {
      const [y, to] = [mid + 6 + i, 11 + wide];
      s.text(since, 5, y, C.dim);
      s.right(brief(coreMs), to, y, C.ink);
      s.text(`(${brief(coreMs / n.cores)})`, to + 1, y, C.dim);
    }
    end = under;
  }

  const machines = groups.map((g) => g.machine);
  const sent = (list: MachineNow[]) =>
    n.runs
      .filter((r) => r.state === "runs" && now - r.at < 2000 && list.some((m) => m.name === r.machine))
      .map((r) => r.at);
  const wire = (ch: string, x: number, y: number, far: number, to: MachineNow[]) => {
    const v = isOld ? 0 : light(far, Math.max(0, ...to.map(share)), sent(to), now);
    const isCold = !isOld && to.length > 0 && to.every((m) => m.state === "starting");
    // (towards one that starts, a few cold spots go)
    const cold = isCold && Math.floor(far * 0.5 - now / 200) % 4 === 0 ? C.cold : C.wire;
    s.text(ch, x, y, v > 0.2 ? heat(v) : cold);
  };
  if (heads.length === 0) {
    s.text("━━╸", OUT, mid, C.wire);
    return end;
  }
  if (n.isOff) {
    s.text("━╸", OUT, mid, C.wire);
    s.text("╺", FORK - 1, mid, C.wire);
  } else for (let x = OUT; x < FORK; x++) wire("━", x, mid, x - OUT, machines);
  const [first, last] = [heads[0]!, heads.at(-1)!];
  for (let y = first; y <= last; y++) {
    const beyond = machines.filter((_, i) => (y === mid ? true : y < mid ? heads[i]! <= y : heads[i]! >= y));
    const isHead = heads.includes(y);
    const [t, b] = [y > first, y < last];
    const ch =
      y === mid
        ? (isHead ? (t && b ? "╋" : t ? "┻" : b ? "┳" : ends.one) : "┫")
        : isHead ? (t && b ? ends.between : t ? ends.last : ends.first) : ends.past; // biome-ignore format: what a corner looks like
    wire(ch, FORK, y, FORK - OUT + 2 * Math.abs(y - mid), beyond);
  }
  for (const [i, m] of machines.entries())
    for (let x = FORK + 1; x < LEFT - 1; x++) wire("━", x, heads[i]!, x - OUT + 2 * Math.abs(heads[i]! - mid), [m]);
  return end;
}

/** Where it runs in full, and how it stands in the queue if it is in one. */
function detailsOf(r: RunNow): [name: string, value: string][] {
  const folder = pathOf(r);
  const { room } = r;
  const why = room && { memory: "for memory", cpus: "for CPUs", turn: "for its turn" }[room.lacks];
  const starts = room && room.ms !== null ? `, starts in about ${about(room.ms)}` : "";
  return [
    ...(folder ? [["folder", folder] as [string, string]] : []),
    ...(r.branch ? [["branch", clean(r.branch)] as [string, string]] : []),
    ...(r.stayed ? [["why", `on the laptop: ${clean(r.stayed)}`] as [string, string]] : []),
    ...(room
      ? [["waits", `${nth(room.nth)} in line, ${why}, needs ${memory(room.needs)}${starts}`] as [string, string]]
      : []),
  ];
}
/** A path without its beginning, if it is too wide: its end says which it is. */
function cutFront(text: string, width: number): string {
  if (widthOf(text) <= width) return text;
  let rest = [...text];
  while (rest.length > 0 && widthOf(rest.join("")) > width - 1) rest = rest.slice(1);
  return `…${rest.join("")}`;
}

/** Below a thin line: what is over, or what the chosen one has printed. */
function drawBelow(
  pen: Pen,
  n: NowView,
  o: { v: View; output: string[] | null; chosen: RunNow | null; y: number; foot: number },
): void {
  const { s, c } = pen;
  const { chosen, y, foot } = o;
  const isOpen = o.v.open && chosen !== null;
  const over = n.runs.filter((r) => r.state === "over" || r.state === "held");
  const room = Math.max(0, foot - y - 1);
  if (room === 0 || (!isOpen && over.length === 0)) return;
  const wide = s.width - 2 * EDGE;
  const command = isOpen ? clean(chosen.command) : "";
  const title = isOpen ? cut(chosen.state === "waits" ? command : `Output of ${command}`, wide - 4) : "Finished";
  s.text(title, EDGE, y, C.ink, { bold: true });
  s.text("─".repeat(Math.max(0, wide - widthOf(title) - 2)), EDGE + widthOf(title) + 2, y, C.hairline);
  if (!isOpen) {
    const machine = (r: RunNow) => n.machines.find((m) => m.name === r.machine) ?? null;
    for (const [i, r] of over.slice(0, room).entries()) drawRun(pen, r, machine(r), y + 1 + i, EDGE);
    return;
  }
  // (they aren't seen now, but the keys still go from one to the next)
  for (const r of over.slice(0, room)) pen.spots.push({ x: 0, y, w: 0, h: 0, is: runSpot(r) });
  const details = detailsOf(chosen);
  let from = y + 1;
  if (details.length > 0 && room >= details.length + 1 + FINISHED) {
    for (const [name, value] of details) {
      s.text(name, EDGE, from, C.dim);
      s.text(cutFront(value, wide - 8), EDGE + 8, from++, C.soft);
    }
    from++;
  } else if (details.length > 0 && room > 1) {
    const [branch, waits] = ["branch", "waits"].map((name) => details.find(([k]) => k === name)?.[1]);
    const rest = waits ? `  waits ${waits}` : branch ? `  on ${branch}` : "";
    const last = cut(rest, Math.floor(wide / 2));
    const path = pathOf(chosen);
    s.text(path ? cutFront(path, wide - widthOf(last)) + last : last.trim(), EDGE, from++, C.soft);
  }
  const isOver = chosen.state === "over" || chosen.state === "held";
  const none = !isOver
    ? "nothing to show yet"
    : o.output === null
      ? "the output wasn't stored"
      : "It didn't print anything.";
  if (!o.output?.length) s.text(none, EDGE, from, C.dim);
  for (const [i, line] of (o.output ?? []).slice(-Math.max(1, foot - from)).entries()) {
    const text = plain(line);
    s.text(cut(text, c.right - EDGE), EDGE, from + i, /^\s*(error\b|fail|✗|×)/i.test(text) ? C.bad : C.soft);
  }
}

/** The keys for what can be done now, and the core the mouse is on. */
function drawEnd(s: Sheet, v: View, n: NowView, now: number): void {
  const run = n.runs.find((r) => r.id === v.run);
  drawFoot(
    s,
    v,
    [
      ["↑↓", "choose a run"],
      ...(run ? [["↵", v.open ? "back" : run.state === "waits" ? "details" : "output"] as [string, string]] : []),
      ...(run?.state === "runs" ? [["x", "stop it"] as [string, string]] : []),
      ...(run?.state === "held" ? [["s", "shell in its folder"] as [string, string]] : []),
      ["tab", "next screen"],
      // (with a run chosen the line is about that, and there is no room for more)
      ...(run ? [] : [["t", n.isOff ? "turn on" : "turn off"] as [string, string]]),
      ["q", "quit"],
    ],
    now,
  );
  const m = v.over && n.machines.find((x) => x.name === v.over!.machine);
  const load = m?.load?.cores[v.over!.core];
  if (!m || load === undefined || v.asking || isSaid(v, now)) return;
  const its = n.runs.find((r) => r.state === "runs" && r.machine === m.name && r.load?.on.includes(v.over!.core));
  const text = `core ${v.over!.core + 1} of ${m.short}  ${Math.round(load * 100)}%  `;
  const who = its ? cut(clean(gist(its.command)), 30) : "free";
  // (beside the longest line of keys)
  if (widthOf(text + who) + 70 <= s.width) s.right(text + who, s.width - EDGE, s.height - 2, C.soft);
}
