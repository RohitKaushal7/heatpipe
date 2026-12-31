import { expect, test } from "bun:test";
import type { Past, PastMachine, RunRow } from "../src/laptop/db.ts";
import { allBusy, factsOf, learnIdle, learnSize, pausesOf, stayedFor, winsOf } from "../src/status/learn.ts";
import { DAY, HOUR, MINUTE, pastOf, SECOND } from "./fleet.ts";

/** A Friday. */
const NOW = new Date("2027-01-15T16:20:00").getTime();
const GB = 2 ** 30;
const SIZES = [4, 8, 16].map((cpus) => ({ slug: `c-${cpus}`, cpus, memory: cpus * 2 * GB, price: cpus / 32 }));
const at = (local: string) => new Date(`2027-01-15T${local}:00`).getTime();
let ids = 0;
const run = (machine: string, from: number, to: number | null, o: Partial<RunRow> = {}): RunRow => ({
  ...{ id: `r${++ids}`, machine, project: "shop-0123abcd", command: "pnpm test", pid: 1, pidStart: "1", at: from },
  ...{ endedAt: to, code: 0, cpuMs: null, ram: null, rule: null, key: null, because: null, reason: null, cpus: null },
  ...o,
});
const machine = (name: string, madeAt: number, goneAt: number | null, o: Partial<PastMachine> = {}): PastMachine => ({
  ...{ name, account: "work", size: "c-16", price: 0.6, madeAt, readyAt: madeAt + MINUTE, goneAt },
  ...{ why: goneAt === null ? null : "idle", from: "image" as const, cpus: 16, memory: 32 * GB },
  ...o,
});
const past = (o: Partial<Past>): Past => ({ machines: [], runs: [], minutes: [], routing: [], images: [], ...o });

/** Two machines on one day: 4 and 2 min of work with 5 min between, 48 min of nothing, and 2 min on another one. */
const morning = (o: Partial<PastMachine> = {}) =>
  past({
    machines: [machine("heatpipe-a", at("09:00"), at("09:22"), o), machine("heatpipe-b", at("10:00"), at("10:13"))],
    runs: [
      run("heatpipe-a", at("09:01"), at("09:05")),
      run("heatpipe-a", at("09:10"), at("09:12")),
      run("heatpipe-b", at("10:01"), at("10:03")),
    ],
  });

test("a pause goes on until a command asks again, which for a cold start is when its machine was made", () => {
  const got = pausesOf(morning(), "work", NOW).map((x) => [
    x.busy / MINUTE,
    x.length / MINUTE,
    x.until,
    x.asker === null,
  ]);
  const never = Number.POSITIVE_INFINITY;
  expect(got).toEqual([
    [4, 5, never, false],
    [2, 48, never, false],
    [2, (NOW - at("10:03")) / MINUTE, never, true],
  ]);
  // One that somebody deleted, or that went with the laptop, would have gone then with any idle time.
  const cut = pausesOf(morning({ goneAt: at("09:14"), why: "the laptop left" }), "work", NOW);
  expect(cut.map((x) => x.until / MINUTE)).toEqual([9, 2, never]);
  expect(pausesOf(morning(), "play", NOW)).toEqual([]);
});

test("runs at the same time, on one machine or two, leave no pause between them", () => {
  const p = past({
    machines: [machine("heatpipe-a", at("09:00"), null), machine("heatpipe-b", at("09:03"), null)],
    runs: [
      run("heatpipe-a", at("09:01"), at("09:20")),
      run("heatpipe-a", at("09:02"), at("09:04")),
      run("heatpipe-b", at("09:04"), at("09:30")),
      run("host:mine:box", at("09:40"), at("09:50")),
      run("here", at("09:40"), at("09:50")),
      run("heatpipe-b", at("16:00"), null),
    ],
  });
  expect(pausesOf(p, "work", NOW).map((x) => [x.busy / MINUTE, x.length / MINUTE])).toEqual([
    [29, 390],
    [20, 0],
  ]);
});

test("another account's machines don't count", () => {
  const p = morning();
  p.machines.push(machine("heatpipe-x", at("09:06"), at("09:30"), { account: "play" }));
  p.runs.push(run("heatpipe-x", at("09:07"), at("09:20")));
  const lengths = pausesOf(p, "work", NOW).map((x) => x.length / MINUTE);
  expect(lengths.slice(0, 2)).toEqual([5, 48]);
});

test("a machine that was started and then not used is paid for all the same", () => {
  const p = morning();
  p.machines.push(machine("heatpipe-c", at("11:00"), at("11:11")));
  expect(pausesOf(p, "work", NOW).map((x) => [x.busy / MINUTE, x.length / MINUTE])).toEqual([
    [4, 5],
    [2, 48],
    [2, 57],
    [0, 319],
  ]);
});

test("what an idle time comes to: the runs, the pauses it keeps a machine for, and a start after each longer one", () => {
  const got = learnIdle(morning(), { account: "work", now: NOW, idleMinutes: 10, price: 0.6, waitingCosts: 0.2 })!;
  const of = (minutes: number) => {
    const { money, waited, total, starts } = got.options.find((x) => x.value === minutes)!;
    return [money, waited, total, starts].map((n) => Math.round(n * 100) / 100);
  };
  // One day at a cent a minute, counted as 30: 8 min of work and what follows it.
  expect(of(10)).toEqual([10.2, 30, 16.2, 30]); // 5 + 10 + 10 idle, 1 start
  expect(of(5)).toEqual([7.2, 30, 13.2, 30]); // 5 + 5 + 5 idle, 1 start
  expect(of(3)).toEqual([5.7, 60, 17.7, 60]); // 3 + 3 + 3 idle, 2 starts
  expect(got.options.map((x) => x.value)).toEqual([1, 2, 3, 5, 7, 10, 12, 15, 20, 30, 45, 60]);
  const odd = learnIdle(morning(), { account: "work", now: NOW, idleMinutes: 8, price: 0.6, waitingCosts: 0.2 })!;
  expect(odd.options.map((x) => x.value)).toEqual([1, 2, 3, 5, 7, 8, 10, 12, 15, 20, 30, 45, 60]);
  expect(learnIdle(past({}), { account: "work", now: NOW, idleMinutes: 10, price: 0.6, waitingCosts: 0.2 })).toBeNull();
});

/** So many days, each from 8 in the morning: 2 min of work, then a pause, as often as there are pauses. As with 10 idle minutes. */
function habit(days: number, pauses: number[]): Past {
  const p = past({});
  for (let ago = days; ago >= 1; ago--) {
    let t = at("08:00") - ago * DAY;
    let m: PastMachine | null = null;
    for (const pause of pauses) {
      if (!m) {
        m = machine(`heatpipe-${ago}-${p.machines.length}`, t, null, { price: 0.5, readyAt: t + 54 * SECOND });
        p.machines.push(m);
        t += 54 * SECOND;
      }
      p.runs.push(run(m.name, t, t + 2 * MINUTE));
      t += 2 * MINUTE;
      if (pause > 10) {
        Object.assign(m, { goneAt: t + 10 * MINUTE, why: "idle" });
        m = null;
      }
      t += pause * MINUTE;
    }
  }
  return p;
}
const SHORT = [1, 2, 3, 4, 2, 1];
const advice = (p: Past, waitingCosts = 0.2) =>
  learnIdle(p, { account: "work", now: NOW, idleMinutes: 10, price: 0.5, waitingCosts })!.advice;

test("somebody who often comes back in the 11th minute is told 12, and somebody who never does isn't", () => {
  expect(advice(habit(14, [...SHORT, 11, 11, 120, 120, 120, 120]))).toEqual({ is: "better", value: 12, sure: "sure" });
  expect(advice(habit(14, [...SHORT, 120, 120, 120, 120]))).toEqual({ is: "better", value: 5, sure: "sure" });
  // To somebody who doesn't mind waiting, the same habit says the opposite.
  expect(advice(habit(14, [...SHORT, 11, 11, 120, 120, 120, 120]), 0.05)).toMatchObject({ is: "better", value: 2 });
});

test("with fewer than seven days it only learns, though every mix of one day agrees", () => {
  const p = habit(1, [...SHORT, 11, 11, 120, 120, 120, 120]);
  expect(advice(p)).toEqual({ is: "learning", days: 1 });
  expect(advice(habit(6, [...SHORT, 11, 11, 120]))).toEqual({ is: "learning", days: 6 });
  expect(advice(habit(7, [...SHORT, 11, 11, 120])).is).not.toBe("learning");
});

test("what hardly matters is left as it is, with what comes to about the same", () => {
  expect(advice(habit(14, [8, 9, 8, 9, 8, 9, 9, 8]))).toEqual({ is: "fits", from: 10, to: 15 });
});

test("how sure: how often it wins over mixes of the days, the same each time", () => {
  expect(winsOf([1, 1, 1], [2, 2, 2])).toBe(1);
  expect(winsOf([2, 2], [2, 2])).toBe(0);
  const [a, b] = [
    [0, 0, 0, 0, 9, 9, 0, 0],
    [2, 2, 2, 2, 2, 2, 2, 2],
  ];
  expect(winsOf(a, b)).toBe(winsOf(a, b));
  expect(winsOf(a, b)).toBeGreaterThan(0.2);
  expect(winsOf(a, b)).toBeLessThan(0.6);
});

test("replayed as it was set, it comes to what the record says was paid", () => {
  const month = pastOf([], new Date("2027-01-12T16:20:00").getTime());
  const now = new Date("2027-01-12T16:20:00").getTime();
  const paid = month.machines.reduce((sum, m) => sum + ((m.goneAt! - m.madeAt) / HOUR) * m.price, 0);
  const got = learnIdle(month, { account: "work", now, idleMinutes: 10, price: 0.5, waitingCosts: 0.2 })!;
  const { money } = got.options.find((x) => x.value === 10)!;
  expect(Math.abs(money / paid - 1)).toBeLessThan(0.05);
  expect(got.advice).toEqual({ is: "better", value: 20, sure: "sure" });
  const size = learnSize(month, { account: "work", now, size: "c-16", sizes: SIZES, waitingCosts: 0.2 })!;
  expect(size.advice).toEqual({ is: "better", value: "c-8", sure: "sure" });
  expect(size.options.map((x) => [x.value, Math.round(x.total), Math.round(x.waited), x.over])).toEqual([
    ["c-4", 85, 389, 81],
    ["c-8", 24, 52, 0],
    ["c-16", 27, 0, 0],
  ]);
});

/** Seven days, each with a machine that was up for an hour and used so many cores and GB in each minute. */
function used(cores: number[], gb: number[], days = 7, cpus = 16): Past {
  const p = past({});
  for (let ago = days - 1; ago >= 0; ago--) {
    const from = at("10:00") - ago * DAY;
    const name = `heatpipe-day${ago}`;
    p.machines.push(machine(name, from, from + HOUR, { price: cpus / 32, cpus }));
    for (let i = 0; i < 60; i++) {
      const most = cores[i % cores.length]!;
      p.minutes.push({ machine: name, at: from + i * MINUTE, cores: most, most, ram: gb[i % gb.length]! * GB });
    }
  }
  return p;
}
const size = (p: Past, o: { size?: string; waitingCosts?: number } = {}) =>
  learnSize(p, { account: "work", now: NOW, size: "c-16", sizes: SIZES, waitingCosts: 0.2, ...o });

test("a machine whose cores are never used could be a smaller one", () => {
  const got = size(used([3, 4, 1], [6]))!;
  expect(got.advice).toEqual({ is: "better", value: "c-4", sure: "sure" });
  // An hour a day for 30 days.
  expect(got.options.map((x) => [x.value, x.money, x.waited, x.over])).toEqual([
    ["c-4", 3.75, 0, 0],
    ["c-8", 7.5, 0, 0],
    ["c-16", 15, 0, 0],
  ]);
});

test("one minute over a smaller machine's memory rules it out, and a minute with more cores than it has makes it slower", () => {
  const p = used([3], [6]);
  p.minutes[5]!.ram = 7.3 * GB; // (more than 90% of 8)
  const got = size(p)!;
  expect(got.options.map((x) => x.over)).toEqual([1, 0, 0]);
  expect(got.advice).toMatchObject({ is: "better", value: "c-8" });
  // 12 of 60 minutes with 16 cores in use: each could take twice as long on 8, and four times on 4.
  const busy = size(used([16, 2, 2, 2, 2], [4]))!;
  expect(busy.options.map((x) => Math.round(x.waited))).toEqual([1080, 360, 0]);
  expect(busy.advice).toEqual({ is: "fits", from: "c-16", to: "c-16" });
});

test("a size is judged only by machines at least as large, and by none if nobody knows it", () => {
  expect(size(used([4], [2], 7, 4), { size: "c-8" })).toBeNull();
  expect(size(used([3], [2]), { size: "s-1vcpu-1gb" })).toBeNull();
  expect(size(past({}))).toBeNull();
  expect(size(used([3], [2], 5))!.advice).toEqual({ is: "learning", days: 5 });
  expect(size(used([3], [2], 7, 16), { size: "c-4" })!.options.map((x) => x.value)).toEqual(["c-4"]);
});

test("the facts: this month at this pace, the longest run, and what a setting could let go to a machine", () => {
  const p = past({
    machines: Array.from({ length: 10 }, (_, i) =>
      machine(`heatpipe-${i}`, at("10:00") - i * DAY, at("12:00") - i * DAY),
    ),
    runs: [
      run("heatpipe-1", at("10:01") - DAY, at("10:43") - DAY),
      run("heatpipe-1", at("10:01") - DAY, at("11:50") - DAY, { command: "heatpipe shell" }),
      ...Array.from({ length: 6 }, (_, i) =>
        run("here", at("09:00") + i * MINUTE, at("09:01") + i * MINUTE, {
          because: "variable",
          reason: "DATABASE_URL is set, but isn't listed under env in the project's configuration",
        }),
      ),
      ...Array.from({ length: 4 }, () =>
        run("here", at("09:30"), at("09:31"), { because: "file", reason: "it names a file" }),
      ),
      ...Array.from({ length: 9 }, () =>
        run("here", at("09:30"), at("09:31"), { because: "short", reason: "it is short" }),
      ),
    ],
  });
  const got = factsOf(p, { account: "work", now: NOW, spent: 12, limit: 50, maxRunHours: 6 });
  // $1.20 a day, and 16 days and 7 h 40 min to go.
  expect(got.month.byEnd).toBeCloseTo(12 + 1.2 * (16 + (7 + 40 / 60) / 24), 2);
  expect([got.month.limit, got.month.reachedAt]).toEqual([50, null]);
  expect(got.longest).toEqual({ ms: 42 * MINUTE, limit: 6 * HOUR });
  expect(stayedFor(p, NOW)).toEqual([
    {
      reason: "DATABASE_URL is set, but isn't listed under env in the project's configuration",
      project: "shop",
      runs: 6,
    },
  ]);
  const tight = factsOf(p, { account: "work", now: NOW, spent: 12, limit: 18, maxRunHours: 6 });
  expect(tight.month.reachedAt! - NOW).toBeCloseTo(5 * DAY, -4);
  const spent = factsOf(past({}), { account: "work", now: NOW, spent: 51, limit: 50, maxRunHours: 6 });
  expect(spent.month).toEqual({ byEnd: 51, limit: 50, reachedAt: NOW });
  const none = factsOf(past({}), { account: "work", now: NOW, spent: 0, limit: 50, maxRunHours: 6 });
  expect(none).toEqual({ month: { byEnd: 0, limit: 50, reachedAt: null }, longest: null });
});

test("how often all cores were busy", () => {
  const share = (p: Past) => allBusy(p, { account: "work", now: NOW, cpus: 16 });
  expect(share(used([16, 15.5, 8, 4, 0.2], [4]))).toBeCloseTo(2 / 4, 6); // (a quiet minute isn't one of them)
  expect(share(used([0.1], [4]))).toBeNull();
  expect(share(past({}))).toBeNull();
});

test("a month of 20,000 runs and 45,000 minutes is worked out in a moment", () => {
  const p = past({});
  for (let i = 0; i < 600; i++) {
    const from = NOW - 29 * DAY + i * 69 * MINUTE;
    p.machines.push(machine(`heatpipe-${i}`, from, from + 60 * MINUTE));
    for (let k = 0; k < 33; k++) p.runs.push(run(`heatpipe-${i}`, from + (1 + k) * MINUTE, from + (1.5 + k) * MINUTE));
    for (let k = 0; k < 75; k++)
      p.minutes.push({ machine: `heatpipe-${i}`, at: from + k * 48_000, cores: 4, most: 9, ram: 3 * GB });
  }
  // (the best of a few: whatever else the laptop does at that moment isn't meant)
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    learnIdle(p, { account: "work", now: NOW, idleMinutes: 10, price: 0.5, waitingCosts: 0.2 });
    learnSize(p, { account: "work", now: NOW, size: "c-16", sizes: SIZES, waitingCosts: 0.2 });
    factsOf(p, { account: "work", now: NOW, spent: 1, limit: 50, maxRunHours: 6 });
    return performance.now() - start;
  });
  expect(Math.min(...times)).toBeLessThan(process.env.CI ? 300 : 60);
});

/** Fourteen days with a pause of 12 min after each of six starts. What starts a machine is `cause`, which then ran on the laptop; what
 * comes to the machine two minutes later was sent there by itself, and takes `ms`. */
function routed(cause: string | null, ms: number, o: { plain?: boolean } = {}): Past {
  const p = past({});
  for (let ago = 13; ago >= 0; ago--)
    for (let k = 0; k < 6; k++) {
      const t = at("08:00") - ago * DAY + k * 20 * MINUTE;
      const name = `heatpipe-${ago}-${k}`;
      const readyAt = t + (o.plain ? 180 : 54) * SECOND;
      p.machines.push(machine(name, t, null, { price: 0.5, readyAt, from: o.plain ? "plain" : "image" }));
      const from = cause ? readyAt + 2 * MINUTE : readyAt;
      if (cause)
        p.runs.push(run("here", t + (cause === "late" ? 78 : 1) * SECOND, t + 100 * SECOND, { because: cause }));
      p.runs.push(run(name, from, from + ms, { because: cause ? "ready" : "waited", rule: "tests" }));
      Object.assign(p.machines.at(-1)!, { goneAt: from + ms + 10 * MINUTE, why: "idle" });
    }
  return p;
}
const waited = (p: Past) =>
  learnIdle(p, { account: "work", now: NOW, idleMinutes: 10, price: 0.5, waitingCosts: 0.2 })!.options.map((x) =>
    Math.round(x.waited),
  );

test("a command that runs on the laptop while a machine starts waits for nothing, so nothing is saved for it", () => {
  const p = routed("short", 10 * SECOND);
  expect(new Set(waited(p))).toEqual(new Set([0]));
  // It costs more and saves nobody a minute.
  const got = advice(p);
  expect(got.is === "better" && got.value > 10).toBe(false);
  // One that waited for as long as it does, and then ran here, has waited.
  expect(waited(routed("late", 60 * SECOND))[0]).toBeGreaterThan(50);
});

test("a command that is sent there by itself waits for a start from the image, and not for minutes", () => {
  const starts = 14 * 6 * (30 / 14);
  expect(waited(routed(null, 60 * SECOND))[0]).toBeCloseTo((starts - 30 / 14) * 0.9, -1);
  expect(new Set(waited(routed(null, 60 * SECOND, { plain: true })))).toEqual(new Set([0]));
  // One that somebody types waits however long it takes.
  const typed = routed(null, 60 * SECOND, { plain: true });
  for (const r of typed.runs) r.because = null;
  expect(waited(typed)[0]).toBeCloseTo((starts - 30 / 14) * 3, -1);
});

test("a base that is built before the first run is no pause", () => {
  const p = past({
    machines: [machine("heatpipe-a", at("09:00"), at("09:16"))],
    runs: [run("heatpipe-a", at("09:05"), at("09:06")), run("heatpipe-a", at("09:08"), at("09:09"))],
  });
  expect(pausesOf(p, "work", NOW).map((x) => [x.busy / MINUTE, x.length / MINUTE])[0]).toEqual([5, 2]);
  // But if it was started for a command that then ran here, it stood there until another one came.
  p.runs.push(run("here", at("09:00") + SECOND, at("09:00") + 9 * SECOND, { because: "short" }));
  expect(
    pausesOf(p, "work", NOW)
      .map((x) => [x.busy / MINUTE, x.length / MINUTE])
      .slice(0, 2),
  ).toEqual([
    [0, 4],
    [1, 2],
  ]);
});

test("a run whose end was noted late counts until its machine was gone, or for as long as one may take", () => {
  const p = morning();
  p.runs[1]!.endedAt = at("09:10") + 3 * DAY; // (the machine went at 9:22)
  expect(pausesOf(p, "work", NOW).map((x) => x.busy / MINUTE)).toEqual([4, 12, 2]);
  const slept = past({
    machines: [machine("heatpipe-a", at("09:00") - DAY, at("08:00"), { why: "the laptop left" })],
    runs: [run("heatpipe-a", at("09:01") - DAY, at("08:00"))],
  });
  expect(pausesOf(slept, "work", NOW, 6).map((x) => x.busy / HOUR)).toEqual([6]);
  const facts = (x: Past) => factsOf(x, { account: "work", now: NOW, spent: 1, limit: 50, maxRunHours: 6 }).longest;
  expect(facts(p)).toEqual({ ms: 4 * MINUTE, limit: 6 * HOUR });
  expect(facts(slept)).toBeNull();
});

test("what would cost less, but not on enough days, isn't called a fit", () => {
  // On one day of fourteen, forty pauses of 4 min; on all others only long ones.
  const p = habit(14, [120, 120, 120, 120]);
  const busy = at("06:00") - 5 * DAY;
  const m = machine("heatpipe-busy", busy - 54 * SECOND, busy + 5 * HOUR, { price: 0.5, readyAt: busy });
  p.machines = [...p.machines.filter((x) => x.madeAt < busy - 6 * HOUR || x.madeAt > busy + 18 * HOUR), m];
  p.runs = p.runs.filter((r) => p.machines.some((x) => x.name === r.machine));
  for (let i = 0; i < 40; i++) p.runs.push(run(m.name, busy + i * 5 * MINUTE, busy + (i * 5 + 1) * MINUTE));
  const got = learnIdle(p, { account: "work", now: NOW, idleMinutes: 2, price: 0.5, waitingCosts: 0.2 })!.advice;
  expect(got).toEqual({ is: "unsure", value: 5 });
});

test("a size with no smaller one beside it isn't said to fit", () => {
  expect(size(used([4], [2], 7, 4), { size: "c-4" })!.advice).toEqual({ is: "alone" });
});

test("another account's starts, and what images cost, don't count twice or at all", () => {
  const p = habit(14, [...SHORT, 120, 120]);
  const before = learnIdle(p, { account: "work", now: NOW, idleMinutes: 10, price: 0.5, waitingCosts: 0.2 })!;
  for (let i = 0; i < 40; i++)
    p.machines.push(machine(`heatpipe-p${i}`, NOW - DAY, NOW - DAY + 9 * MINUTE, { account: "play", readyAt: NOW - DAY + 5 * MINUTE })); // biome-ignore format: a line
  expect(learnIdle(p, { account: "work", now: NOW, idleMinutes: 10, price: 0.5, waitingCosts: 0.2 })).toEqual(before);
  // What is spent already has an image with its whole month.
  const images = [{ account: "work", madeAt: NOW - 14 * DAY, goneAt: null, bytes: 30e9 }];
  const facts = factsOf(past({ images }), { account: "work", now: NOW, spent: 1.8, limit: 50, maxRunHours: 6 });
  expect(facts.month.byEnd).toBeCloseTo(1.8, 6);
});

test("a clock that was set back leaves runs that lie ahead, and no pause of less than nothing", () => {
  const p = morning();
  p.machines.push(machine("heatpipe-ahead", NOW + 5 * MINUTE, null));
  p.runs.push(run("heatpipe-ahead", NOW + 6 * MINUTE, null));
  const got = pausesOf(p, "work", NOW);
  expect(Math.min(...got.map((x) => x.length), ...got.map((x) => x.busy))).toBe(0);
});
