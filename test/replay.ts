import { type Going, type Place, plan } from "../src/laptop/room.ts";

// Goes through the commands of many days as one machine would have had them, with and without turns. How much two of them slow each
// other down is as it was measured on 30 Dec 2026, on 16 CPUs with one project's tests: alone 111 s, on 8 of the CPUs 144 s, two on
// 8 each 224 s, two that share all of them 250 s.

const [CPUS, RAM] = [16, 30e9];
/** The work of so many cores at full speed is all it does, whatever its 16 are asked for. */
const WORK = 8.5;
/** What a command is seen to use, what it could do with that, and its memory. */
type Shape = { cores: number; work: number; ram: number };
/** `takes`: alone on the machine. In ms, as `at`. */
export type Job = { at: number; takes: number; shape: Shape };
export const LARGE: Shape = { cores: 13.6, work: 8.5, ram: 13.5e9 };
export const HALF: Shape = { cores: 6.6, work: 6.6, ram: 7e9 };
export const TYPES: Shape = { cores: 5, work: 5, ram: 4e9 };
export const MIDDLE: Shape = { cores: 3, work: 3, ram: 4e9 };
export const LITTLE: Shape = { cores: 2, work: 2, ram: 1e9 };

function slower(runs: Job[]): number {
  const work = runs.reduce((sum, r) => sum + r.shape.work, 0);
  if (work <= WORK) return 1;
  return (WORK / work) * (runs.filter((r) => r.shape.cores >= 13).length > 1 ? 0.89 : 1);
}

export type Replayed = { lost: number[]; waited: number[]; overMemory: number };
/** What each command lost to the others, by its length alone, and how long it stood in the queue. Small ones aren't counted. */
export function replay(jobs: Job[], hasTurns: boolean): Replayed {
  const all = jobs.toSorted((a, b) => a.at - b.at).map((job, i) => ({ ...job, id: `${i}` }));
  type One = (typeof all)[number];
  const isSmall = (j: One) => j.takes < 20_000 && j.shape.ram < 2e9;
  const needs = (j: One) => ({
    cores: j.shape.cores,
    ram: j.shape.ram,
    ms: j.takes,
    longest: j.takes,
    isKnown: true,
    seat: null,
  });
  let queue: One[] = [];
  let runs: { job: One; from: number; left: number }[] = [];
  const got: Replayed = { lost: [], waited: [], overMemory: 0 };
  let [now, next] = [0, 0];
  while (next < all.length || runs.length > 0) {
    const speed = slower(runs.map((r) => r.job));
    const comes = all[next]?.at ?? Number.POSITIVE_INFINITY;
    const late = queue.map((j) => j.at + 120_000).filter((x) => x > now);
    const then = Math.min(comes, ...late, ...runs.map((r) => now + r.left / speed));
    for (const r of runs) r.left -= (then - now) * speed;
    now = then;
    for (const { job } of runs.filter((r) => r.left <= 1e-3))
      if (!isSmall(job)) got.lost.push(now - job.at - job.takes);
    runs = runs.filter((r) => r.left > 1e-3);
    while (next < all.length && all[next]!.at <= now) queue.push(all[next++]!);
    let go = queue;
    if (hasTurns && queue.length > 0) {
      const going = runs.map((r): Going => ({ needs: needs(r.job), has: null, for: now - r.from }));
      const m: Place = { name: "m", cpus: CPUS, ram: RAM, others: { cores: 0, ram: 0 }, runs: going };
      const asking = queue.map((j) => ({ id: j.id, waited: now - j.at, may: ["m"], needs: needs(j) }));
      const { give } = plan([m], asking, { after: () => 0 });
      go = give.map((g) => queue.find((j) => j.id === g.id)!);
    }
    queue = queue.filter((j) => !go.includes(j));
    for (const job of go) {
      runs.push({ job, from: now, left: job.takes });
      if (!isSmall(job)) got.waited.push(now - job.at);
    }
    const large = runs.filter((r) => !isSmall(r.job));
    if (large.length > 1 && large.reduce((sum, r) => sum + r.job.shape.ram, 0) > RAM) got.overMemory++;
  }
  return got;
}
