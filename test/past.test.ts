import { expect, test } from "bun:test";
import path from "node:path";
import type { MinuteRow, Past, PastMachine, RunRow } from "../src/laptop/db.ts";
import {
  busyHours,
  dayStarts,
  days,
  gist,
  heaviest,
  keyOf,
  lives,
  type Sentence,
  sentences,
  stayed,
  typicalStart,
  work,
} from "../src/status/past.ts";

const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (local: string) => new Date(local).getTime(); // (no zone: the laptop's own)
/** A Friday. */
const NOW = at("2027-01-15T16:20:00");

let ids = 0;
/** A run that took `ms` and used that much of one core, unless said otherwise. */
const run = (start: number, ms: number, o: Partial<RunRow> = {}): RunRow => ({
  ...{ id: `r${++ids}`, machine: "heatpipe-aaaaaa", project: "shop-0123abcd", command: "pnpm test" },
  ...{ pid: 1, pidStart: "1", at: start, endedAt: start + ms, code: 0, cpuMs: ms, ram: null },
  ...{ rule: null, key: null, because: null, reason: null },
  ...o,
});
const machine = (madeAt: number, goneAt: number | null, o: Partial<PastMachine> = {}): PastMachine => ({
  ...{ name: "heatpipe-aaaaaa", account: "work", size: "c-16", price: 0.5, madeAt, readyAt: madeAt + MIN, goneAt },
  ...{ why: goneAt === null ? null : "idle", from: "image" as const, cpus: 16, memory: 32 * 2 ** 30 },
  ...o,
});
const past = (o: Partial<Past> = {}): Past => ({ machines: [], runs: [], minutes: [], routing: [], images: [], ...o });

test("days begin at midnight by the laptop's own calendar", () => {
  const starts = dayStarts(NOW, 7);
  expect(starts.length).toBe(8);
  expect([starts[0], starts[6], starts[7]]).toEqual([
    at("2027-01-09T00:00:00"),
    at("2027-01-15T00:00:00"),
    at("2027-01-16T00:00:00"),
  ]);
});

test("a day on which the clocks change is as long as it is", () => {
  const file = path.resolve(import.meta.dir, "../src/status/past.ts");
  const script = `const { dayStarts } = await import(${JSON.stringify(file)});
    const s = dayStarts(new Date("2026-03-30T12:00:00").getTime(), 3);
    console.log(JSON.stringify(s.slice(1).map((x, i) => (x - s[i]) / 3600000)));`;
  const r = Bun.spawnSync(["bun", "-e", script], { env: { ...process.env, TZ: "Europe/Berlin" } });
  expect(JSON.parse(r.stdout.toString())).toEqual([24, 23, 24]);
});

test("a machine's life: starting, running, idle, and what it cost", () => {
  const t = (time: string) => at(`2027-01-15T${time}:00`);
  const runs = [run(t("10:03"), 5 * MIN), run(t("10:01"), 4 * MIN)];
  const [life] = lives(past({ machines: [machine(t("10:00"), t("10:18"))], runs }), NOW);
  expect(life).toMatchObject({ startingMs: MIN, runningMs: 7 * MIN, idleMs: 10 * MIN });
  expect(life!.dollars).toBeCloseTo(0.15, 6);
  expect(life!.runs.map((r) => r.at)).toEqual([t("10:01"), t("10:03")]);

  // One from before heatpipe noted it: how long it took to start isn't known, so that isn't made up.
  const old = machine(t("10:00"), t("10:18"), { readyAt: null, from: null });
  const [before] = lives(past({ machines: [old], runs }), NOW);
  expect(before).toMatchObject({ startingMs: null, runningMs: 7 * MIN, idleMs: 11 * MIN });
});

test("lives: the newest first, one that is up until now, one still starting, and a run without an end", () => {
  const machines = [
    machine(NOW - 3 * HOUR, NOW - 2 * HOUR, { name: "heatpipe-gone" }),
    machine(NOW - 30 * MIN, null, { name: "heatpipe-up" }),
    machine(NOW - 20 * S, null, { name: "heatpipe-starts", readyAt: null }),
  ];
  const runs = [run(NOW - 10 * MIN, 0, { machine: "heatpipe-up", endedAt: null, code: null, cpuMs: null })];
  const all = lives(past({ machines, runs }), NOW);
  expect(all.map((l) => l.name)).toEqual(["heatpipe-starts", "heatpipe-up", "heatpipe-gone"]);
  expect(all[0]).toMatchObject({ startingMs: 20 * S, runningMs: 0, idleMs: 0 });
  expect(all[1]).toMatchObject({ startingMs: MIN, runningMs: 10 * MIN, idleMs: 19 * MIN });
  // The cloud bills a minute at least.
  expect(all[0]!.dollars).toBeCloseTo(0.5 / 60, 6);
});

test("what lasts over midnight is shared out between the days", () => {
  const made = at("2027-01-13T23:30:00");
  const runs = [run(made + 20 * MIN, 20 * MIN)]; // 23:50 to 00:10
  const l = lives(past({ machines: [machine(made, made + HOUR)], runs }), NOW);
  const all = days(l, runs, NOW, 7);
  const [before, after] = [all[4]!, all[5]!];
  expect([before.at, after.at]).toEqual([at("2027-01-13T00:00:00"), at("2027-01-14T00:00:00")]);
  const dollars = (d: typeof before) => d.running + d.idle + d.starting;
  expect([dollars(before), dollars(after)]).toEqual([expect.closeTo(0.25, 6), expect.closeTo(0.25, 6)]);
  expect([before.running, after.running]).toEqual([expect.closeTo(0.5 / 6, 6), expect.closeTo(0.5 / 6, 6)]);
  expect([before.starting, after.starting]).toEqual([expect.closeTo(0.5 / 60, 6), 0]);
  expect([before.runs, after.runs, before.starts, after.starts]).toEqual([1, 0, 1, 0]);
  expect([before.work, after.work]).toEqual([600, 600]);
});

test("busy hours: core-seconds in each hour of each day, of all commands or of one", () => {
  const start = at("2027-01-14T09:45:00");
  const runs = [
    run(start, 30 * MIN, { cpuMs: 2 * HOUR }),
    run(at("2027-01-15T10:00:00"), MIN, { command: "tsc" }),
    run(at("2026-12-01T10:00:00"), MIN),
  ];
  const all = busyHours(runs, NOW, 7);
  expect([all.length, all[0]!.length]).toEqual([7, 24]);
  expect([all[5]![9], all[5]![10], all[6]![10]]).toEqual([3600, 3600, 60]);
  expect(all.flat().reduce((a, b) => a + b)).toBeCloseTo(7260, 6);
  const one = busyHours(runs, NOW, 7, keyOf(runs[1]!));
  expect(one.flat().filter(Boolean)).toEqual([60]);
});

test("work is the CPU time it used, or how long it took where nobody knows", () => {
  expect(work(run(0, 5000, { cpuMs: 40_000 }))).toBe(40_000);
  expect(work(run(0, 5000, { cpuMs: null }))).toBe(5000);
  expect(work(run(0, 0, { endedAt: null, cpuMs: null }))).toBe(0);
});

test("the heaviest commands: the same text in one project is one, and so is what has the same key", () => {
  const today = at("2027-01-15T09:00:00");
  const runs = [
    run(today, 10 * S, { cpuMs: 100 * S }),
    run(today + MIN, 30 * S, { cpuMs: 100 * S }),
    run(today, 10 * S, { project: "other-0123abcd", cpuMs: 150 * S }),
    run(today, 20 * S, { command: "cd a && tsc", key: "tsc", cpuMs: 10 * S }),
    run(today + HOUR, 24 * S, { command: "tsc -b", key: "tsc", cpuMs: 10 * S }),
    run(at("2026-12-25T09:00:00"), 9 * HOUR), // (too long ago)
  ];
  const got = heaviest(runs, NOW, 7);
  expect(got.map((c) => [c.text, c.project, c.runs, c.typical])).toEqual([
    ["pnpm test", "shop", 2, 20 * S],
    ["pnpm test", "other", 1, 10 * S],
    ["tsc -b", "shop", 2, 22 * S],
  ]);
  expect(got[0]!.daily).toEqual([null, null, null, null, null, null, 20 * S]);
  const many = Array.from({ length: 9 }, (_, i) => run(today, (i + 1) * S, { command: `c${i}` }));
  expect(heaviest(many, NOW, 7).map((c) => c.text)).toEqual(["c8", "c7", "c6", "c5", "c4"]);
});

test("a shell is no command: how long somebody looked around says nothing", () => {
  const today = at("2027-01-15T09:00:00");
  const shells = ["heatpipe shell", "heatpipe shell --run abc123"].map((command) => run(today, HOUR, { command }));
  expect(heaviest([...shells, run(today, S, { command: "heatpipe shellfish" })], NOW, 7).map((c) => c.text)).toEqual([
    "heatpipe shellfish",
  ]);
});

test("a run that was stopped counts as a run and as work, but not as a time or a failure", () => {
  const today = at("2027-01-15T09:00:00");
  const runs = [run(today, 10 * S), run(today + MIN, 90 * S, { code: null }), run(today + HOUR, 2 * S, { code: 1 })];
  expect(heaviest(runs, NOW, 7)[0]).toMatchObject({ runs: 3, failed: 1, typical: 10 * S });
  const stopped = heaviest([runs[1]!], NOW, 7)[0]!;
  expect(stopped).toMatchObject({ runs: 1, failed: 0, typical: null, trend: null });
});

/** So many successful runs of this length on each of these days, counted back from today. */
const steady = (o: Partial<RunRow>, ms: number, perDay: number, from: number, to: number): RunRow[] =>
  Array.from({ length: from - to + 1 }, (_, i) => from - i).flatMap((ago) =>
    Array.from({ length: perDay }, (_, k) => run(at("2027-01-15T09:00:00") - ago * DAY + k * 10 * MIN, ms, o)),
  );

test("a trend is the last three days against those before, with at least five runs on both sides", () => {
  const slower = [...steady({}, 20 * S, 2, 6, 3), ...steady({}, 27 * S, 2, 2, 0)];
  expect(heaviest(slower, NOW, 7)[0]!.trend).toBeCloseTo(0.35, 6);
  const few = [...steady({}, 20 * S, 2, 6, 3), ...steady({}, 27 * S, 4, 0, 0)];
  expect(heaviest(few, NOW, 7)[0]!.trend).toBeNull();
  const failing = [...steady({}, 20 * S, 2, 6, 3), ...steady({ code: 1 }, 27 * S, 2, 2, 0)];
  expect(heaviest(failing, NOW, 7)[0]!.trend).toBeNull();
});

const say = (list: Sentence[]) => list.map((s) => (s.rest ? `${s.lead}: ${s.rest}` : s.lead));

test("it says which command got slower", () => {
  const runs = [
    ...steady({ command: "pnpm test core" }, 20 * S, 3, 6, 3),
    ...steady({ command: "pnpm test core" }, 27.2 * S, 3, 2, 0),
    ...steady({ command: "tsc" }, 10 * S, 3, 6, 0),
  ];
  expect(say(sentences(past({ runs }), NOW, 7, 10))).toEqual([
    "pnpm test core got 36% slower: typically 27 s now, 20 s before",
  ]);
  const hardly = [...steady({}, 20 * S, 3, 6, 3), ...steady({}, 21.8 * S, 3, 2, 0)];
  expect(sentences(past({ runs: hardly }), NOW, 7, 10)).toEqual([]);
  // One that has several lines, and is long.
  const long = runs.map((r) =>
    r.command === "tsc" ? r : { ...r, command: `bash -c \nexport A=1;\t${"x ".repeat(90)}` },
  );
  const [first] = sentences(past({ runs: long }), NOW, 7, 10);
  expect(first!.lead).toMatch(/^x x[x ]*… got 36% slower$/);
  expect(first!.lead.length).toBeLessThan(65);
  const odd = runs.map((r) => (r.command === "tsc" ? r : { ...r, command: "pnpm \x1b[2Jtest\x07 \x1b]0;x\x07core" }));
  expect(sentences(past({ runs: odd }), NOW, 7, 10)[0]!.lead).toBe("pnpm test core got 36% slower");
});

test("a saved image costs a little each day, from when it was made until it is gone", () => {
  const images = [
    { madeAt: at("2027-01-10T12:00:00"), goneAt: at("2027-01-13T00:00:00"), bytes: 10e9 },
    { madeAt: at("2027-01-13T00:00:00"), goneAt: null, bytes: 20e9 },
  ];
  const got = days([], [], NOW, 7, images).map((d) => d.image / ((10 * 0.06) / 30)); // (in days of the first one)
  for (const [i, n] of [0, 0.5, 1, 1, 2, 2, (2 * (16 + 20 / 60)) / 24].entries()) expect(got[i]!).toBeCloseTo(n, 6);
});

/** A machine a day with these runs on it, each `[start, length]` in minutes from when it was ready. */
function daily(n: number, pattern: [number, number][], o: { up: number } & Partial<PastMachine>): Past {
  const p = past();
  for (let ago = n - 1; ago >= 0; ago--) {
    const { up, ...more } = o;
    const [name, made] = [`heatpipe-day${ago}`, at("2027-01-15T09:00:00") - ago * DAY];
    p.machines.push(machine(made, made + up * MIN, { name, ...more }));
    for (const [from, length] of pattern) p.runs.push(run(made + (1 + from) * MIN, length * MIN, { machine: name }));
  }
  return p;
}

test("it says what idle time costs, and what going sooner would save", () => {
  // Each day a minute to start, 10 min of runs, a pause of 8 and the last 10 min: 29 min, 18 of them idle.
  const pattern: [number, number][] = [
    [0, 5],
    [13, 3],
    [16, 2],
  ];
  const p = daily(7, pattern, { up: 29, price: 1 });
  const paid = (7 * 29) / 60;
  expect(paid).toBeGreaterThan(1);
  // Over 5 min: 3 of the pause and 5 of the end, each day, less what 7 more starts of a minute cost.
  const saves = (7 * (3 + 5 - 1)) / 60;
  expect(say(sentences(p, NOW, 7, 10))).toContain(
    `62% of the bill is idle time: going after 5 min instead of 10 saves $${saves.toFixed(2)}, for 7 more cold starts`,
  );
  // Under a dollar it isn't worth a word.
  expect(say(sentences(daily(7, pattern, { up: 29, price: 0.1 }), NOW, 7, 10)).join()).not.toContain("idle");
});

test("the bill has the saved images in it, and a smaller machine makes none of them cheaper", () => {
  const p = daily(7, [[0, 5], [13, 3], [16, 2]], { up: 29, price: 1 }); // biome-ignore format: a line
  const images = [{ madeAt: at("2026-12-01T00:00:00"), goneAt: null, bytes: 100e9 }];
  const [paid, saved] = [(7 * 29) / 60, ((100 * 0.06) / 30) * (6 + (16 + 20 / 60) / 24)];
  const share = Math.round((((7 * 18) / 60) * 100) / (paid + saved));
  const idle = sentences({ ...p, images }, NOW, 7, 10).find((x) => x.lead.includes("idle"))!;
  expect(idle.lead).toBe(`${share}% of the bill is idle time`);
  expect(share).toBeLessThan(50);
});

test("it says when a smaller machine would do", () => {
  const p = daily(7, [[0, 9], [9, 10], [19, 9]], { up: 30, price: 1 }); // biome-ignore format: a line of runs
  const minute = (m: PastMachine, i: number, most: number): MinuteRow => ({
    ...{ machine: m.name, at: m.madeAt + (1 + i) * MIN, cores: 4, most, ram: 1 },
  });
  // 28 busy minutes a day, 2 of them with more than 8 cores, and a quiet one.
  p.minutes = p.machines.flatMap((m) => [
    ...Array.from({ length: 28 }, (_, i) => minute(m, i, i < 2 ? 15 : 7.9)),
    { ...minute(m, 28, 0.1), cores: 0.05 },
  ]);
  expect(say(sentences(p, NOW, 7, 10))).toContain(
    "More than 8 cores were busy 7% of the time: a machine half the size would have cost $1.75 less, with those runs slower",
  );
  const often = { ...p, minutes: p.minutes.map((m, i) => ({ ...m, most: i % 3 ? m.most : 12 })) };
  expect(say(sentences(often, NOW, 7, 10)).join()).not.toContain("half the size");
  const mixed = { ...p, machines: p.machines.map((m, i) => (i ? m : { ...m, size: "c-8", cpus: 8 })) };
  expect(say(sentences(mixed, NOW, 7, 10)).join()).not.toContain("half the size");
});

test("it says what cold starts took", () => {
  const p = daily(30, [[0, 1]], { up: 3, price: 0.1 });
  for (const [i, m] of p.machines.entries()) {
    m.readyAt = m.madeAt + 44 * S;
    if (i === 3) Object.assign(m, { from: "plain", readyAt: m.madeAt + 185 * S });
  }
  const waited = Math.round((29 * 44 + 185) / 60);
  expect(say(sentences(p, NOW, 30, 10))).toEqual([
    `30 cold starts, ${waited} min of waiting: 1 of them from plain Ubuntu, which takes 3 min instead of 44 s`,
  ]);
  for (const m of p.machines) Object.assign(m, { from: "image", readyAt: m.madeAt + 44 * S });
  expect(say(sentences(p, NOW, 30, 10))).toEqual(["30 cold starts, 22 min of waiting: typically 44 s"]);
  expect(typicalStart(p)).toEqual({ image: 44 * S, plain: null });
  // Fewer than 20 runs say nothing worth a sentence.
  expect(sentences(p, NOW, 7, 10)).toEqual([]);
});

/** Every number in it, wherever it is. */
function numbers(x: unknown): number[] {
  if (typeof x === "number") return [x];
  return x && typeof x === "object" ? Object.values(x).flatMap(numbers) : [];
}
test("an empty record, and one from before, give no errors and nothing that isn't a number", () => {
  const old = daily(7, [[0, 5], [6, 2], [9, 1]], { up: 20, price: 1, readyAt: null, from: null, cpus: null, memory: null }); // biome-ignore format: a line
  for (const r of old.runs) r.cpuMs = null;
  const never = past({ machines: [machine(NOW - HOUR, NOW - HOUR, { readyAt: null })] });
  for (const p of [past(), old, never])
    for (const n of [7, 30] as const) {
      const l = lives(p, NOW);
      const got = [l, days(l, p.runs, NOW, n), busyHours(p.runs, NOW, n), heaviest(p.runs, NOW, n)];
      const all = [...got, sentences(p, NOW, n, 10), typicalStart(p)];
      expect(numbers(all).filter((x) => !Number.isFinite(x))).toEqual([]);
      expect(JSON.stringify(sentences(p, NOW, n, 10))).not.toMatch(/NaN|Infinity|null|undefined/);
    }
  expect(sentences(past(), NOW, 7, 10)).toEqual([]);
  expect(days([], [], NOW, 7).length).toBe(7);
});

test("a month of 20,000 runs is worked out in a moment", () => {
  const p = past();
  for (let i = 0; i < 20_000; i++) {
    const start = NOW - 29 * DAY + i * 2 * MIN;
    p.runs.push(run(start, 30 * S, { command: `pnpm test ${i % 200}`, machine: `heatpipe-m${i % 600}` }));
  }
  heaviest(p.runs, NOW, 30);
  // (the best of a few: whatever else the laptop does at that moment isn't meant)
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    heaviest(p.runs, NOW, 30);
    busyHours(p.runs, NOW, 30);
    sentences(p, NOW, 30, 10);
    return performance.now() - start;
  });
  expect(Math.min(...times)).toBeLessThan(process.env.CI ? 300 : 60);
});

const routed = (at: number, ms: number, because: string, o: Partial<RunRow> = {}): RunRow =>
  run(at, ms, { because, rule: "tests", machine: because === "ready" ? "heatpipe-aaaaaa" : "here", cpuMs: null, ...o });

test("how much of the heavy work left the laptop is counted in time, and what nobody routed counts on neither side", () => {
  const today = at("2027-01-15T09:00:00");
  const runs = [
    routed(today, 6 * MIN, "ready"),
    routed(today + HOUR, 3 * MIN, "waited", { machine: "heatpipe-aaaaaa" }),
    ...Array.from({ length: 12 }, (_, i) =>
      routed(
        today + i * MIN,
        5 * S,
        i < 4 ? "quick" : i < 6 ? "short" : i < 9 ? "file" : i < 11 ? "late" : "no-machine",
      ),
    ),
    run(today, HOUR), // (typed as `heatpipe run`)
    routed(today - 40 * DAY, HOUR, "short"),
  ];
  expect(stayed(past({ runs }), NOW, 7)).toEqual({
    share: 0.9,
    stayed: 12,
    reasons: [["were short", 6], ["needed an ignored file", 3], ["had no machine ready", 3]],
    offDays: 0,
  }); // biome-ignore format: a table
  expect(stayed(past({ runs: [run(today, HOUR)] }), NOW, 7)).toBeNull();
  const odd = stayed(
    past({ runs: ["variable", "ffmpeg", "input", "whatever"].map((b) => routed(today, S, b)) }),
    NOW,
    7,
  )!;
  expect(odd.reasons).toEqual([["had a variable of its own", 1], ["needed the same ffmpeg", 1], ["was given input", 1]]); // biome-ignore format: a table
  expect(odd.share).toBe(0);
});

test("days on which routing was off are counted, also when that goes on", () => {
  const p = past({ runs: [routed(at("2027-01-15T09:00:00"), MIN, "ready")] });
  const off = (from: string, to?: string) =>
    stayed({ ...p, routing: [{ at: at(from), isOn: false }, ...(to ? [{ at: at(to), isOn: true }] : [])] }, NOW, 7)!
      .offDays;
  expect(off("2027-01-12T00:00:00", "2027-01-14T00:00:00")).toBe(2);
  expect(off("2027-01-12T10:00:00", "2027-01-12T11:00:00")).toBe(0); // (an hour is no day)
  expect(off("2026-12-01T00:00:00", "2027-01-10T00:00:00")).toBe(1);
  expect(off("2027-01-14T01:00:00")).toBe(2);
});

test("the first sentence says how much left the laptop, and why the rest stayed", () => {
  const p = daily(7, [[0, 3], [4, 3], [8, 3]], { up: 20, price: 0.1 }); // biome-ignore format: a line
  for (const r of p.runs) Object.assign(r, { because: "ready", rule: "tests" });
  const here = Array.from({ length: 14 }, (_, i) =>
    routed(at("2027-01-14T10:00:00") + i * MIN, 27 * S, i < 9 ? "short" : i < 12 ? "file" : "late"),
  );
  p.runs.push(...here);
  expect(say(sentences(p, NOW, 7, 10))[0]).toBe(
    "91% of the heavy work left the laptop: 14 stayed: 9 were short, 3 needed an ignored file, 2 had no machine ready",
  );
  p.routing = [{ at: at("2027-01-10T00:00:00"), isOn: false }, { at: at("2027-01-12T00:00:00"), isOn: true }]; // biome-ignore format: a line
  expect(say(sentences(p, NOW, 7, 10))[0]).toContain("routing was off on 2 days, which aren't counted");
  p.runs = p.runs.filter((r) => r.machine !== "here");
  p.routing = [];
  expect(say(sentences(p, NOW, 7, 10))[0]).toBe("100% of the heavy work left the laptop");
  expect(sentences(p, NOW, 7, 10).length).toBeLessThanOrEqual(4);
});

test("what ran on the laptop is no machine, costs nothing, and doesn't make a command look faster or slower", () => {
  const today = at("2027-01-15T09:00:00");
  const runs = [run(today, 20 * S), run(today + MIN, 90 * S, { machine: "here", because: "short" })];
  const p = past({ runs, machines: [machine(today - MIN, today + HOUR)] });
  const [l] = [lives(p, NOW)];
  expect([l.length, l[0]!.runs.length]).toEqual([1, 1]);
  expect(days(l, runs, NOW, 7)[6]).toMatchObject({ runs: 1, work: 20 });
  expect(busyHours(runs, NOW, 7)[6]![9]).toBe(20);
  expect(heaviest(runs, NOW, 7)[0]).toMatchObject({ runs: 1, typical: 20 * S });
});

test("a command is named by what it is about, not by what is written around it", () => {
  const about: [string, string][] = [
    ["pnpm test packages/core", "pnpm test packages/core"],
    ["bash -c pnpm test 2>&1 | tail -50", "pnpm test 2>&1 | tail -50"],
    ["sh -c \nexport A=/tmp/x; pnpm test", "pnpm test"],
    [
      "bash -lc export A=/tmp/x B=2; TIMEFORMAT='wall %R user %U'; time node scripts/test.mjs a.test.ts",
      "node scripts/test.mjs a.test.ts",
    ],
    ["/bin/bash -c cd packages/web && NODE_ENV=test CI=1 pnpm build", "pnpm build"],
    ['bash -c set -euo pipefail\nX="a b"; cargo test', "cargo test"],
    ["env A=1 pnpm test", "env A=1 pnpm test"],
    ["mise exec -- pnpm test core", "pnpm test core"],
    ["bash -c cd web && mise x node@24 -- pnpm test", "pnpm test"],
    ["mise exec --", "mise exec --"],
    ["bash -c export A=1", "export A=1"],
    ["bash build.sh", "bash build.sh"],
    ["cd x", "cd x"],
    ["time", "time"],
    ["bash -c # a note\nfor i in 1 2; do echo $i; done", "for i in 1 2; do echo $i; done"],
  ];
  for (const [typed, want] of about) expect(gist(typed)).toBe(want);
  // However long it is.
  const start = performance.now();
  gist(`bash -c ${"export A=1; ".repeat(5000)}x`);
  gist(`bash -c ${"A='".repeat(20_000)}`);
  expect(performance.now() - start).toBeLessThan(50);
});
