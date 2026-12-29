import { heat } from "../../../src/status/colors.ts";
import { MINUTES, type Outcome, type Run, simulate } from "./model.ts";

// What is drawn and said for a number of agents. The build does it once, for the page as it arrives, and the browser for every other
// number.

export const MOST = 8;
export const FIRST = 5;
const TOTAL = MINUTES * 60;
const percent = (seconds: number) => `${((seconds / TOTAL) * 100).toFixed(3)}%`;

export type Bar = { key: string; left: string; width: string; top: string; color: string; says: string };
export type Side = { bars: Bar[]; lines: string[]; line: string; waiting: string; done: string; degrees: string };
export type Picture = { sides: [alone: Side, withHeatpipe: Side]; who: string; sums: string };

/** How much longer than usual it took, from violet for not at all to bright yellow for four times. */
export const slowness = (times: number) => heat(0.42 + 0.47 * Math.sqrt((Math.min(4, Math.max(1, times)) - 1) / 3));
const long = (s: number) =>
  s < 60
    ? `${Math.round(s)} s`
    : `${Math.floor(Math.round(s) / 60)} min ${String(Math.round(s) % 60).padStart(2, "0")} s`;

function side(o: Outcome, count: number): Side {
  const middle = (agent: number) => `${(((agent + 0.5) / count) * 100).toFixed(3)}%`;
  const bars = o.runs.flatMap((runs, agent) =>
    runs.flatMap((r: Run, n) => {
      const all: Bar[] = [];
      const top = middle(agent);
      const add = (what: string, from: number, to: number, color: string, says: string) =>
        all.push({ key: `${agent}.${n}${what}`, left: percent(from), width: percent(to - from), top, color, says });
      const wait = r.begins - r.from;
      if (wait > 2)
        add("c", r.from, r.begins, "var(--cold)", `Agent ${agent + 1} waits ${long(wait)} for the machine to boot`);
      const took = r.to - r.begins;
      const about = `${r.isDone ? long(took) : "still running"}, usually ${long(r.usual)}`;
      if (took > 0) add("r", r.begins, r.to, slowness(took / r.usual), `Agent ${agent + 1}, ${r.name}: ${about}`);
      return all;
    }),
  );
  // From 44 degrees at the bottom to 98 at the top, in a box of 180 by 54. A thin band and not a line: a line that is stretched with its
  // box and keeps its width loses its colours in Safari.
  const edge = (y: number) => o.temperatures.map((t, i) => `${i} ${(98 - t + y).toFixed(1)}`);
  const line = `M${[...edge(-4), ...edge(4).reverse()].join("L")}Z`;
  return {
    ...{ bars, line, lines: o.runs.map((_, agent) => middle(agent)) },
    waiting: `${Math.round(o.waiting * 100)}%`,
    done: `of ${count === 1 ? "its" : "their"} time spent waiting, ${o.done} commands finished`,
    degrees: `laptop at ${Math.round(o.temperatures.at(-1)!)}°`,
  };
}

export function pictureOf(count: number): Picture {
  const [alone, withHeatpipe] = [simulate(count, false), simulate(count, true)];
  return {
    sides: [side(alone, count), side(withHeatpipe, count)],
    who: count === 1 ? "agent" : "agents",
    sums: `In ${MINUTES} minutes ${count === 1 ? "it finishes" : "they finish"} ${withHeatpipe.done} commands with heatpipe and ${alone.done} without.`,
  };
}
