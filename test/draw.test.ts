import { expect, test } from "bun:test";
import type { Status } from "../src/laptop/messages.ts";
import { heat } from "../src/status/colors.ts";
import { makeDrawer, makeWarm, type Shown } from "../src/status/draw.ts";
import { firstView, type Screen } from "../src/status/view.ts";
import { nowView } from "../src/status/views.ts";
import { type Box, FLEETS, pastOf, statusOf } from "./fleet.ts";
import { SIZES, testSheet } from "./sheet.ts";

const NOW = new Date("2027-01-12T16:20:00").getTime();
const shown = (boxes: Box[], o: Partial<Shown> = {}): Shown => ({
  ...{ status: statusOf(boxes, NOW), heardAt: NOW, past: pastOf(boxes, NOW), degrees: 47, output: null, trouble: null },
  ...{ waitingCosts: 0.2, mistake: null, config: null },
  ...o,
});

test("cores warm up fast, cool down slowly, and get there", () => {
  const warm = makeWarm();
  const at = (load: number, now: number) => {
    const n = nowView(statusOf(FLEETS.one, NOW), pastOf([], NOW, 7), NOW, null);
    n.machines[0]!.load!.cores = [load];
    return warm(n, now).machines[0]!.load!.cores[0]!;
  };
  expect(at(0.2, NOW)).toBe(0.2); // (as it is when one begins to look)
  const up = at(1, NOW + 100);
  expect(up).toBeCloseTo(0.2 + 0.8 * 0.6, 6);
  const down = at(0, NOW + 200);
  expect(down).toBeCloseTo(up * (1 - 0.16), 6);
  let last = down;
  for (let i = 3; i < 80; i++) last = at(0, NOW + i * 100);
  expect(last).toBeLessThan(0.001);
});

test("a screen is drawn often only while something moves on it", () => {
  const d = makeDrawer();
  const v = firstView(NOW - 60_000);
  const idle: Box = { ...FLEETS.one[0]!, runs: [] };
  const starting: Box = { ...FLEETS.three[1]!, waits: [] };
  expect([FLEETS.one, [starting], [idle], []].map((b) => d.isMoving(v, shown(b), NOW))).toEqual([
    true,
    true,
    false,
    false,
  ]);
  const other = { ...v, screen: "machines" as const };
  expect([NOW - 400, NOW - 4000].map((openedAt) => d.isMoving({ ...other, openedAt }, shown(FLEETS.one), NOW))).toEqual(
    [true, false],
  );
});

test("each screen is drawn, with its name open in the frame", () => {
  const d = makeDrawer();
  const on = (screen: Screen, x = shown(FLEETS.three), more = {}) => {
    const s = testSheet(123, 38);
    d.draw(s, { ...firstView(NOW - 60_000), screen, ...more }, x, NOW);
    return s;
  };
  expect(on("now").toString()).toContain("4 runs on 2 machines");
  const machines = on("machines");
  expect(machines.toString()).toContain("machines in 7 days");
  expect(machines.at(10, 1).bold).toBe(true);
  const x = shown(FLEETS.three);
  expect(on("history", x).toString()).toContain("Busy hours");
  // What is chosen counts, though the record is the same.
  expect(on("history", x, { range: 30 }).toString()).not.toBe(on("history", x).toString());
  // It says of the idle time what Settings says, and both go by what is set.
  expect(on("settings", x).toString()).toMatch(/10 min +→ +20 min/);
  expect(on("history", x).toString()).toContain("20 min instead of 10 would suit you better, see Settings");
  const account = { ...x.status!.accounts[0]!, idleMinutes: 20 } as Status["accounts"][number];
  const patient = { ...x, status: { ...x.status!, accounts: [account] } };
  expect(on("settings", patient).toString()).toMatch(/20 min +fits you/);
  expect(on("history", patient).toString()).toContain("the 20 min a machine waits suit you");
});

test("every screen says when the daemon doesn't answer, and nothing on it looks like now until it does", () => {
  for (const [w, h] of SIZES)
    for (const screen of ["now", "machines", "history", "settings"] as const) {
      const look = (o: Partial<Shown>) => {
        const s = testSheet(w, h);
        makeDrawer().draw(s, { ...firstView(NOW - 60_000), screen }, shown(FLEETS.three, o), NOW);
        return s;
      };
      expect(look({ heardAt: NOW - 500 }).toString()).not.toMatch(/asking the daemon|no answer/);
      const late = look({ heardAt: NOW - 60_000 });
      expect(late.toString()).toMatch(/asking the daemon again|no answer/);
      if (w >= 97) expect(late.toString()).toContain("asking the daemon again");
      expect(look({ heardAt: 0, status: null }).toString()).toMatch(/asking the daemon(?! again)|no answer/);
      if (screen !== "machines") continue;
      const dots = (s: ReturnType<typeof look>) =>
        s.lines().flatMap((l, y) => [...l].flatMap((ch, x) => (ch === "●" ? [s.at(x, y).fg] : [])));
      expect(dots(look({}))).toContain(heat(0.7));
      expect(dots(late)).not.toContain(heat(0.7));
    }
});

test("what Settings and History say is worked out once, not at every drawing or answer of the daemon", () => {
  const x = shown([]);
  const some = x.past.runs;
  x.past.runs = Array.from({ length: 20_000 }, (_, i) => ({ ...some[i % some.length]!, id: `x${i}` }));
  const d = makeDrawer();
  const look = (screen: Screen, o: Partial<Shown> = {}) => {
    const s = testSheet(123, 38);
    const start = performance.now();
    d.draw(s, { ...firstView(NOW - 60_000), screen }, { ...x, ...o }, NOW);
    return { took: performance.now() - start, text: s.toString() };
  };
  const first = look("settings");
  look("history");
  // (the best of a few: whatever else the laptop does at that moment isn't meant)
  const again = Array.from({ length: 5 }, () => look("settings", { status: statusOf([], NOW) }));
  expect(Math.min(...again.map((a) => a.took))).toBeLessThan(first.took / 4);
  expect(again[0]!.text).toBe(first.text);
  // What is set, or the value of waiting, changes it at once.
  expect(look("settings", { waitingCosts: 0.01 }).text).not.toBe(first.text);
});

test("the output that is shown is the chosen run's", () => {
  const d = makeDrawer();
  const v = { ...firstView(NOW), run: "7be2f4", open: true };
  const draw = (output: Shown["output"]) => {
    const s = testSheet(123, 38);
    d.draw(s, v, shown(FLEETS.one, { output }), NOW);
    return s.toString();
  };
  expect(draw({ run: "7be2f4", lines: ["Compiling serde"] })).toContain("Compiling serde");
  expect(draw({ run: "another", lines: ["of another"] })).not.toContain("of another");
});

test("a month with 20,000 runs costs a drawing nothing", () => {
  const x = shown(FLEETS.one);
  const some = x.past.runs;
  x.past.runs = Array.from({ length: 20_000 }, (_, i) => ({ ...some[i % some.length]!, id: `x${i}` }));
  const [d, s, v] = [makeDrawer(), testSheet(123, 38), firstView(NOW)];
  d.draw(testSheet(123, 38), v, x, NOW);
  const start = performance.now();
  for (let i = 0; i < 5; i++) d.isMoving(v, x, NOW + i);
  expect(performance.now() - start).toBeLessThan(5);
  // The daemon answers each second with the same record: only the machines are looked at anew.
  const again = performance.now();
  d.isMoving(v, { ...x, status: statusOf(FLEETS.one, NOW) }, NOW);
  expect(performance.now() - again).toBeLessThan(80); // (once a second)
  expect(s.width).toBe(123);
});
