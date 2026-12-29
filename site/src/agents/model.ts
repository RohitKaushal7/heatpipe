// Several agents who edit, run something heavy and wait for it: on a laptop alone, and with a machine beside it. The agents and what
// they run are the same both times. A model, as the page says, and not a measurement.

export const MINUTES = 15;
const TOTAL = MINUTES * 60;
const LAPTOP = 8;
const MACHINE = 16;
/** One of the machine's cores against one of the laptop's. */
const EACH = 0.75;
const COLD_START = 45;
const WARM_START = 0.3;
/** Seconds of one core, how many cores it can use on the laptop, and on the machine. */
const COMMANDS = [
  { name: "pnpm test", work: 240, here: 4, there: 12 },
  { name: "tsc --noEmit", work: 26, here: 1, there: 1 },
  { name: "vitest run", work: 130, here: 3, there: 6 },
  { name: "pnpm test", work: 240, here: 4, there: 12 },
  { name: "remotion render", work: 420, here: 6, there: 12 },
];

/** In seconds from the start. */
export type Run = { name: string; from: number; begins: number; to: number; usual: number; isDone: boolean };
export type Outcome = {
  /** What each agent ran. */
  runs: Run[][];
  /** The laptop's temperature every five seconds. */
  temperatures: number[];
  /** The part of all their time that the agents wait. */
  waiting: number;
  done: number;
};

/** The same for the same numbers, so that agent 3 does the same things whatever else changes. */
const chance = (agent: number, n: number) => {
  const x = Math.sin(agent * 127.1 + n * 311.7 + 7) * 43758.5453;
  return x - Math.floor(x);
};

export function simulate(count: number, withMachine: boolean): Outcome {
  const step = 0.5;
  const agents = Array.from({ length: count }, (_, i) => ({
    free: 6 + chance(i, 99) * 38,
    now: null as (Run & { left: number; most: number }) | null,
    runs: [] as Run[],
  }));
  let temperature = 48;
  let ready = withMachine ? Number.POSITIVE_INFINITY : 0;
  const temperatures: number[] = [];
  for (let t = 0; t < TOTAL; t += step) {
    for (const [i, a] of agents.entries()) {
      if (a.now || t < a.free) continue;
      const c = COMMANDS[Math.floor(chance(i, a.runs.length) * COMMANDS.length)]!;
      if (ready === Number.POSITIVE_INFINITY) ready = t + COLD_START;
      const begins = withMachine ? Math.max(ready, t + WARM_START) : t;
      const about = { name: c.name, from: t, begins, to: TOTAL, usual: c.work / c.here, isDone: false };
      a.now = { ...about, left: c.work, most: withMachine ? c.there : c.here };
    }
    const running = agents.flatMap((a) => (a.now && t >= a.now.begins ? [a.now] : []));
    const wanted = running.reduce((sum, r) => sum + r.most, 0);
    const cores = withMachine ? MACHINE : LAPTOP - 1; // (the agents and the editor take one)
    const share = Math.min(1, cores / Math.max(1, wanted));
    const tooHot = Math.min(1, Math.max(0, (temperature - 84) / 12));
    const speed = share * (withMachine ? EACH : 1 - 0.32 * tooHot);
    const load = withMachine ? 0.16 + count * 0.012 : Math.min(1, (wanted + 1) / LAPTOP);
    temperature += ((46 + 51 * load - temperature) * step) / 38;
    if (t % 5 === 0) temperatures.push(temperature);
    for (const [i, a] of agents.entries()) {
      if (!a.now || t < a.now.begins) continue;
      a.now.left -= a.now.most * speed * step;
      if (a.now.left > 0) continue;
      const { left: _, most: __, ...run } = a.now;
      a.runs.push({ ...run, to: t + step, isDone: true });
      a.now = null;
      a.free = t + 35 + chance(i, a.runs.length + 49) * 70;
    }
  }
  for (const a of agents) {
    if (!a.now) continue;
    const { left: _, most: __, ...run } = a.now;
    a.runs.push({ ...run, begins: Math.min(run.begins, TOTAL) });
  }
  const runs = agents.map((a) => a.runs);
  const waited = runs.flat().reduce((sum, r) => sum + r.to - r.from, 0);
  const done = runs.flat().filter((r) => r.isDone).length;
  return { runs, temperatures, waiting: waited / (count * TOTAL), done };
}
