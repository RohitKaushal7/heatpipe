import { expect, test } from "bun:test";
import type { Past } from "../src/laptop/db.ts";
import { C } from "../src/status/colors.ts";
import { drawHistory } from "../src/status/history.ts";
import type { Learned } from "../src/status/learn.ts";
import { dayStarts, keyOf, type Range } from "../src/status/past.ts";
import { firstView, press, type Spot, type View } from "../src/status/view.ts";
import { historyView } from "../src/status/views.ts";
import { DAY, HOUR, MINUTE, pastOf } from "./fleet.ts";
import { SIZES, type TestSheet, testSheet } from "./sheet.ts";

/** A Tuesday afternoon. */
const NOW = new Date("2027-01-12T16:20:00").getTime();
const WIDE = [123, 38] as const;
const EMPTY: Past = { machines: [], runs: [], minutes: [], routing: [], images: [] };
const PAST = pastOf([], NOW);
/** What Config makes of it. */
const ADVICE: Learned<number> = { now: 10, options: [], days: 27, advice: { is: "better", value: 20, sure: "sure" } };
type Options = { size?: readonly [number, number]; view?: Partial<View>; past?: Past };
function draw(o: Options = {}): { s: TestSheet; spots: Spot[]; v: View } {
  const s = testSheet(...(o.size ?? WIDE));
  const v: View = { ...firstView(NOW - MINUTE), screen: "history", ...o.view };
  const h = historyView(o.past ?? PAST, v, ADVICE, NOW, 8);
  return { s, v, spots: drawHistory(s, v, h, NOW) };
}
const rowOf = (s: TestSheet, text: string | RegExp) => {
  const at = s.find(text);
  if (!at) throw new Error(`${text} isn't there:\n${s}`);
  return at.y;
};
const daysOf = (spots: Spot[]) => spots.filter((x): x is Spot & { is: { day: number } } => "day" in x.is);
const commandsOf = (spots: Spot[]) => spots.filter((x): x is Spot & { is: { command: string } } => "command" in x.is);
const RANGES: Range[] = [7, 30];

for (const size of SIZES)
  for (const range of RANGES)
    test(`${range} days at ${size.join(" by ")}`, () => {
      const { s } = draw({ size, view: { range } });
      expect(s.toString()).toMatchSnapshot();
      expect(s.toString()).not.toMatch(/NaN|undefined|null|Infinity/);
    });

test("a day is one column, from its date to the last command", () => {
  for (const size of SIZES)
    for (const range of RANGES) {
      const { s, spots } = draw({ size, view: { range } });
      const days = daysOf(spots);
      expect(days.map((d) => d.is.day)).toEqual(dayStarts(NOW, range).slice(0, range));
      expect(new Set(days.map((d) => d.w)).size).toBe(1);
      for (const [i, d] of days.slice(1).entries()) expect(d.x).toBe(days[i]!.x + days[i]!.w);
      // Whatever has a colour of heat or of cost lies inside a column, and each day that had work has some in each part.
      const [cost, commands] = [rowOf(s, "Cost"), rowOf(s, "Commands")];
      const worked = (at: number) => PAST.runs.some((r) => r.at >= at && r.at < at + DAY && r.code === 0);
      const has = (d: Spot, from: number, to: number) =>
        s.lines().slice(from, to).some((l) => /[▀▁▂▃▄▅▆▇█]/.test(l.slice(d.x, d.x + d.w))); // biome-ignore format: a line
      for (const d of days) {
        const foot = d.y + d.h;
        const parts = [has(d, d.y + 1, cost), has(d, cost, commands), has(d, commands + 1, foot)];
        if (!worked(d.is.day)) expect(parts.slice(0, 1)).toEqual([false]);
        else expect(parts.slice(0, 2)).toEqual([true, true]);
      }
    }
});

test("the ground breaks between the three parts and nowhere else", () => {
  for (const size of SIZES)
    for (const range of RANGES) {
      const { s, spots } = draw({ size, view: { range } });
      const d = daysOf(spots)[1]!;
      const isBare = (y: number) => s.at(d.x, y).bg === C.page;
      const rows = Array.from({ length: d.h }, (_, i) => d.y + i).filter(isBare);
      expect(rows).toEqual([rowOf(s, "Cost") - 1, rowOf(s, "Commands")]);
      expect([isBare(d.y - 1), isBare(d.y + d.h)]).toEqual([true, true]);
    }
});

test("days take turns with two grounds, or weeks from Monday on", () => {
  const grounds = (range: Range) => {
    const { s, spots } = draw({ view: { range } });
    return daysOf(spots).map((d) => [new Date(d.is.day).getDay(), s.at(d.x, d.y).bg] as const);
  };
  const week = grounds(7);
  for (const [i, [, bg]] of week.slice(1).entries()) expect(bg).not.toBe(week[i]![1]);
  const month = grounds(30);
  for (const [i, [day, bg]] of month.slice(1).entries())
    if (day === 1) expect(bg).not.toBe(month[i]![1]);
    else expect(bg).toBe(month[i]![1]);
  expect(new Set([...week, ...month].map(([, bg]) => bg))).toEqual(new Set([C.groundA, C.groundB]));
});

const bright = (hex: string) => [1, 3, 5].reduce((sum, i) => sum + Number.parseInt(hex.slice(i, i + 2), 16), 0);
/** The brightest colour among a column's bars. */
function brightest(s: TestSheet, d: Spot, from: number, to: number): number {
  let most = 0;
  for (let y = from; y < to; y++)
    for (let x = d.x; x < d.x + d.w; x++) if (/[▀▁▂▃▄▅▆▇█]/.test(s.at(x, y).char)) most = Math.max(most, bright(s.at(x, y).fg)); // biome-ignore format: a line
  return most;
}

test("a chosen day keeps its colours and its ground, the others step back, and the numbers are that day's", () => {
  const day = dayStarts(NOW, 7)[6]!;
  const all = draw();
  const one = draw({ view: { day } });
  const [mine, other] = [daysOf(one.spots)[6]!, daysOf(one.spots)[5]!];
  expect(one.s.at(mine.x, mine.y).bg).toBe(all.s.at(mine.x, mine.y).bg);
  expect(one.s.find("Today")).toMatchObject({ y: 3 });
  const head = one.s.lines()[mine.y]!.indexOf("Today");
  expect([one.s.at(head, mine.y).bold, all.s.at(head, mine.y).bold]).toEqual([true, false]);
  const [from, to] = [mine.y + 1, mine.y + mine.h];
  expect(brightest(one.s, mine, from, to)).toBe(brightest(all.s, mine, from, to));
  expect(brightest(one.s, other, from, to)).toBeLessThan(brightest(all.s, other, from, to));
  // The numbers: at the top, beside the cost, and of the commands.
  const its = PAST.runs.filter((r) => r.at >= day);
  expect(one.s.lines()[3]).toContain(`Today: ${its.length} runs, `);
  expect(all.s.lines()[3]).toContain(`${PAST.runs.filter((r) => r.at >= dayStarts(NOW, 7)[0]!).length} runs, `);
  const paid = (s: TestSheet) => Number(/running +\$([\d.]+)/.exec(s.toString())![1]);
  expect(paid(one.s)).toBeLessThan(paid(all.s));
  const key = commandsOf(one.spots)[0]!;
  const count = its.filter((r) => keyOf(r) === key.is.command).length;
  expect(
    one.s
      .lines()
      [key.y]!.slice(mine.x + mine.w)
      .trim(),
  ).toStartWith(count === 0 ? "" : `${count} `);
});

test("a chosen command dims the others and filters the hours", () => {
  const { s: all, spots } = draw();
  const [first, second] = commandsOf(spots);
  const { s } = draw({ view: { command: second!.is.command } });
  expect([s.at(4, first!.y).fg, s.at(4, second!.y).fg, s.at(2, second!.y).char]).toEqual([C.dim, C.ink, "›"]);
  expect(s.at(5, second!.y).bg).toBe(C.chosen);
  const blocks = (x: TestSheet) => x.lines().slice(6, rowOf(x, "Cost") - 1).join("").replace(/[^▀]/g, "").length; // biome-ignore format: a line
  expect(blocks(s)).toBeLessThan(blocks(all));
  expect(blocks(s)).toBeGreaterThan(0);
});

test("the cost has the saved images in it, by themselves and in the sum", () => {
  const sums = (images: Past["images"]) => {
    const { s } = draw({ past: { ...PAST, images } });
    const part = (name: string) => Number(new RegExp(`■ ${name} +\\$([\\d.]+)`).exec(s.toString())?.[1]);
    const all = Number(/cold starts?, \$([\d.]+)/.exec(s.toString())![1]);
    return { all, image: part("image"), parts: ["image", "starting", "idle", "running"].map(part) };
  };
  const without = sums([]);
  const got = sums([{ account: null, madeAt: NOW - 30 * DAY, goneAt: null, bytes: 100e9 }]);
  expect(without.image).toBe(0);
  expect(got.image).toBeCloseTo((100 * 0.06 * (6 + (16 + 20 / 60) / 24)) / 30, 2);
  expect(got.all).toBeCloseTo(without.all + got.image, 1);
  expect(got.parts.reduce((a, b) => a + b, 0)).toBeCloseTo(got.all, 1);
});

test("each day has its cost above it, and together they are the sum beside them", () => {
  for (const size of SIZES.slice(2)) {
    const { s, spots } = draw({ size });
    const line = s.lines()[rowOf(s, "Cost")]!;
    const its = daysOf(spots).map((d) =>
      Number(
        line
          .slice(d.x, d.x + d.w)
          .trim()
          .replace("$", "") || 0,
      ),
    );
    const sum = Number(/Cost +\$([\d.]+)/.exec(line)![1]);
    expect(its.filter((n) => n > 0).length).toBeGreaterThan(3);
    expect(Math.abs(its.reduce((a, b) => a + b, 0) - sum)).toBeLessThan(0.04); // (each is rounded)
  }
  // Where days are narrow it is only the one that cost most, and the chosen one.
  const costsOf = (view: Partial<View>) => {
    const { s } = draw({ view: { range: 30, ...view } });
    return s
      .lines()
      [rowOf(s, "Cost")]!.slice(30)
      .match(/\$[\d.]+/g);
  };
  expect(costsOf({})).toHaveLength(1);
  expect(costsOf({ day: dayStarts(NOW, 30)[29]! })).toHaveLength(2);
});

test("beside the cost is for how long machines were starting, idle and running, and together that is how long they were up", () => {
  const MACHINE = { ...PAST.machines[0]!, madeAt: NOW - 3 * HOUR, readyAt: NOW - 3 * HOUR + 6 * MINUTE, goneAt: NOW - HOUR }; // biome-ignore format: a line
  const run = {
    ...PAST.runs[0]!,
    machine: MACHINE.name,
    at: NOW - 2.5 * HOUR,
    endedAt: NOW - 2.5 * HOUR + 24 * MINUTE,
  };
  const past = { ...EMPTY, machines: [MACHINE], runs: [run] };
  const text = draw({ past }).s.toString();
  expect(text).toMatch(/Cost +\$1\.00 +2\.0h/);
  expect(text).toMatch(/starting +\$0\.05 +6m/);
  expect(text).toMatch(/idle +\$0\.75 +1\.5h/);
  expect(text).toMatch(/running +\$0\.20 +24m/);
});

test("the load that the laptop was spared is said as on Now: of one core, and of all the laptop's", () => {
  const run = { ...PAST.runs[0]!, at: NOW - HOUR, endedAt: NOW - HOUR + 10 * MINUTE, cpuMs: 2 * HOUR };
  const past = { ...EMPTY, runs: [run] };
  expect(draw({ past }).s.lines()[3]).toContain("1 run, load spared 2.0h (15m on the laptop's 8 cores), 0 cold starts");
  for (const size of SIZES) expect(draw({ size }).s.lines()[3]).toMatch(/load spared \S+h \(\S+h/);
});

test("the hours begin where work begins", () => {
  const at = (time: string) => {
    const start = new Date(`2027-01-11T${time}:00`).getTime();
    return { ...PAST.runs[0]!, id: time, at: start, endedAt: start + 5 * MINUTE };
  };
  const first = (time: string) => /(\d\d):00/.exec(draw({ past: { ...EMPTY, runs: [at(time), at("22:00")] } }).s.toString())![1]; // biome-ignore format: a line
  expect(["10:15", "08:00", "03:59", "13:00"].map(first)).toEqual(["08", "08", "00", "12"]);
});

test("a record that begins in the middle: the days before are empty, and don't say nought dollars", () => {
  const since = dayStarts(NOW, 7)[4]!;
  const past = { machines: PAST.machines.filter((m) => m.madeAt >= since), runs: PAST.runs.filter((r) => r.at >= since), minutes: [], routing: [], images: [] }; // biome-ignore format: a line
  const { s } = draw({ past, view: { day: dayStarts(NOW, 7)[1]! } });
  expect(s.lines()[3]).toContain("nothing was recorded");
  expect(s.toString()).not.toContain("$0.00");
  const few = draw({ past: { ...past, runs: past.runs.slice(0, 5) } }).s;
  expect(few.toString()).not.toContain("●");
});

test("the sentences say what to take from it, and go first when there is no room for them", () => {
  const { s } = draw();
  expect(s.toString()).toMatch(/● pnpm test packages\/core got \d+% slower {2}typically \d+ s now, \d+ s before/);
  expect(s.toString()).toMatch(
    /● \d+% of the bill is idle time {2}20 min instead of 10 would suit you better, see Config/,
  );
  for (const size of SIZES) expect(draw({ size }).s.toString()).toContain("Commands");
});

test("nothing yet: it says when to come back", () => {
  for (const size of SIZES)
    expect(draw({ size, past: EMPTY }).s.toString()).toContain(
      "Nothing has run yet. This fills up after a day of work.",
    );
});

test("it can be gone through with the keys, at every size", () => {
  for (const size of SIZES)
    for (const range of RANGES) {
      let { v, spots } = draw({ size, view: { range } });
      const go = (name: string) => {
        v = press(v, { name }, spots, NOW).view;
        ({ spots } = draw({ size, view: v }));
      };
      for (let i = 0; i < range + 2; i++) go("left");
      expect(v.day).toBe(dayStarts(NOW, range)[0]!);
      go("right");
      expect(v.day).toBe(dayStarts(NOW, range)[1]!);
      go("down");
      expect(v.command).toBe(commandsOf(spots)[0]!.is.command);
      go("escape");
      expect([v.day, v.command]).toEqual([null, null]);
    }
});

test("it opens hot and cools down to what it was within 0.7 s", () => {
  const heatAt = (ago: number) => {
    const { s, spots } = draw({ view: { openedAt: NOW - ago } });
    return daysOf(spots).reduce((sum, d) => sum + brightest(s, d, d.y + 1, rowOf(s, "Cost") - 1), 0);
  };
  expect(heatAt(50)).toBeGreaterThan(heatAt(300));
  expect(heatAt(300)).toBeGreaterThan(heatAt(700));
  expect(heatAt(700)).toBe(heatAt(10 * HOUR));
});

test("the same command in two folders is told apart", () => {
  const past = structuredClone(PAST);
  for (const [i, r] of past.runs.filter((r) => r.command === "cargo build --release").entries())
    Object.assign(r, { key: `k${i % 2}`, root: "/w/shop", folder: i % 2 ? "apps/web" : "packages/platform" });
  for (const size of SIZES) {
    const text = draw({ past, size: [size[0], 38] }).s.toString();
    expect(text).toMatch(/^ {4}cargo.* (apps|…)\/web /m);
    expect(text).toMatch(/^ {4}cargo.* …\/?plat\S+ /m);
  }
});
