import { expect, test } from "bun:test";
import { HALF, type Job, LARGE, LITTLE, MIDDLE, replay, TYPES } from "./replay.ts";

// Whether turns are worth it, on days that are made up but have the shape of real ones: half of the commands take under 6 s, one in ten
// about a minute or more, one in a hundred over five, and mostly there is one at a time.

const HOUR = 3_600_000;
const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);

test("the model takes as long as the machine did", () => {
  const seconds = (...jobs: Pick<Job, "takes" | "shape">[]) =>
    replay(jobs.map((j) => ({ ...j, at: 0 })), false).lost.map((ms, i) => Math.round((ms + jobs[i]!.takes) / 1000)); // biome-ignore format: a line
  const large = { takes: 111_000, shape: LARGE };
  const half = { takes: 144_000, shape: HALF };
  expect(seconds(large)).toEqual([111]);
  expect(seconds(large, large)).toEqual([249, 249]);
  expect(seconds(half, half)).toEqual([224, 224]);
});

/** Working days in which commands often come in twos and threes. The same ones for the same seed. */
function madeUp(seed: number, days: number, perDay: number): Job[] {
  let a = seed;
  const dice = () => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    return a / 2 ** 32;
  };
  const bell = () => Math.sqrt(-2 * Math.log(1 - dice())) * Math.cos(2 * Math.PI * dice());
  const jobs: Job[] = [];
  for (let day = 0; day < days; day++)
    for (let n = 0; n < perDay; ) {
      const at = day * 24 * HOUR + dice() * 9 * HOUR;
      const together = dice() < 0.3 ? 2 + Math.floor(dice() * 2) : 1;
      for (let i = 0; i < together; i++, n++) {
        const takes = Math.min(900_000, 6000 * Math.exp(1.7 * bell()));
        const isTypes = dice() < 0.3;
        const shape = isTypes ? TYPES : takes >= 60_000 ? LARGE : takes >= 20_000 ? MIDDLE : LITTLE;
        jobs.push({ at: at + i * dice() * 30_000, takes: Math.max(500, takes), shape });
      }
    }
  return jobs;
}
test("over many weeks less time is lost with turns than without, and never more memory taken than there is", () => {
  // (one busy afternoon can go either way: what counts is what comes of many)
  let [without, turns, over] = [0, 0, 0];
  for (let seed = 1; seed <= 40; seed++) {
    const jobs = madeUp(seed * 977, 15, 200);
    const [a, b] = [replay(jobs, false), replay(jobs, true)];
    expect(a.lost.length).toBe(b.lost.length);
    expect(b.overMemory).toBe(0);
    without += sum(a.lost);
    turns += sum(b.lost);
    over += a.overMemory;
  }
  expect(turns).toBeLessThan(0.95 * without);
  expect(over).toBeGreaterThan(100); // (or there was nothing to keep from happening)
}, 30_000);

test("large ones that come together, as from several agents, lose much less with turns", () => {
  const jobs = [0, 5, 9, 14].map((s): Job => ({ at: s * 1000, takes: 111_000, shape: LARGE }));
  const [without, turns] = [replay(jobs, false), replay(jobs, true)].map((r) => sum(r.lost)) as [number, number];
  expect(turns).toBeLessThan(0.6 * without);
});
