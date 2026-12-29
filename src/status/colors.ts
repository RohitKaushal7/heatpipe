// The colours of DESIGN.md, and no others. A test compares them.

export const C = {
  page: "#000000",
  groundA: "#08060b",
  groundB: "#0f0c14",
  chosen: "#17111f",
  hairline: "#2e2438",
  spine: "#5b4a78",
  wire: "#46365f",
  ink: "#f4eee6",
  soft: "#a59aa3",
  dim: "#867c8c",
  cold: "#5aa9d6",
  idle: "#54329a",
  memory: "#9a93c9",
  good: "#8fbfa6",
  bad: "#ff6b5e",
};

/** From nothing to all of it, as a thermal camera has it. */
const STOPS: [at: number, hex: string][] = [
  [0, C.page],
  [0.12, "#160a3a"],
  [0.28, "#4a0e76"],
  [0.45, "#9e1c70"],
  [0.6, "#de3e3e"],
  [0.75, "#fa801a"],
  [0.88, "#ffcc3e"],
  [1, "#fffae0"],
];
const STEPS = 256;
const channels = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const SCALE = Array.from({ length: STEPS + 1 }, (_, i) => {
  const v = i / STEPS;
  const next = Math.max(
    1,
    STOPS.findIndex(([at]) => at >= v),
  );
  const [[from, a], [to, b]] = [STOPS[next - 1]!, STOPS[next]!];
  const part = (v - from) / (to - from);
  const [x, y] = [channels(a), channels(b)];
  return `#${x.map((c, k) => Math.round(c + (y[k]! - c) * part).toString(16)).map((c) => c.padStart(2, "0")).join("")}`; // biome-ignore format: one step after the other
});
/** The colour of a load, from 0 to 1. */
export const heat = (v: number): string => SCALE[Math.round(Math.min(1, Math.max(0, v || 0)) * STEPS)]!;
/** Where a load steps back to when something else is chosen. */
export const faded = (v: number): number => 0.1 + v * 0.22;
