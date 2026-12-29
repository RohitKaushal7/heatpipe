import { expect, test } from "bun:test";
import type { Past, PastMachine, RunRow } from "../src/laptop/db.ts";
import { learnIdle, pausesOf, winsOf } from "../src/status/learn.ts";
import { DAY, HOUR, MINUTE, pastOf, SECOND } from "./fleet.ts";

/** A Friday. */
const NOW = new Date("2027-01-15T16:20:00").getTime();
const GB = 2 ** 30;
const at = (local: string) => new Date(`2027-01-15T${local}:00`).getTime();
let ids = 0;
const run = (machine: string, from: number, to: number | null, o: Partial<RunRow> = {}): RunRow => ({
  ...{ id: `r${++ids}`, machine, project: "shop-0123abcd", command: "pnpm test", pid: 1, pidStart: "1", at: from },
  ...{ endedAt: to, code: 0, cpuMs: null, ram: null, rule: null, key: null, because: null, reason: null },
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
  const got = pausesOf(morning(), "work", NOW).map((x) => [x.busy / MINUTE, x.length / MINUTE, x.until, x.isLast]);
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
});
