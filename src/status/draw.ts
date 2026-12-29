import type { Past } from "../laptop/db.ts";
import type { Status } from "../laptop/messages.ts";
import { drawConfig } from "./config.ts";
import { askingAgain, drawFrame, isLate } from "./frame.ts";
import { drawHistory } from "./history.ts";
import { drawMachines } from "./machines.ts";
import { drawNow } from "./now.ts";
import type { Setup } from "./setup.ts";
import type { Sheet } from "./sheet.ts";
import type { Spot, View } from "./view.ts";
import { configView, historyView, machinesView, type NowView, nowView, suitsOf, usedOf } from "./views.ts";

/** Everything the page is drawn from. */
export type Shown = {
  /** What the daemon said last, and when. */
  status: Status | null;
  heardAt: number;
  /** What went wrong when it was asked last. */
  trouble: string | null;
  past: Past;
  degrees: number | null;
  /** The end of what a run printed. No lines: that wasn't kept. */
  output: { run: string; lines: string[] | null } | null;
  /** What a minute of waiting counts as, in dollars, and what is wrong with that in config.toml, if anything. */
  waitingCosts: number;
  mistake: string | null;
  /** What is written down. Null until it has been read. */
  setup: Setup | null;
};
export type Drawer = {
  draw(s: Sheet, v: View, x: Shown, now: number): Spot[];
  /** Whether there is more to see in the next moment. */
  isMoving(v: View, x: Shown, now: number): boolean;
};

/** Cores that warm up within a moment and cool down more slowly, as metal does: what is measured comes once a second. */
export function makeWarm(): (n: NowView, now: number) => NowView {
  const warm = new Map<string, number[]>();
  let last = 0;
  return (n, now) => {
    const seconds = Math.min(0.2, Math.max(0, (now - last) / 1000));
    last = now;
    const machines = n.machines.map((m) => {
      if (!m.load) {
        warm.delete(m.name);
        return m;
      }
      const before = warm.get(m.name);
      const cores = m.load.cores.map((to, i) => {
        const from = before?.[i] ?? to;
        return from + (to - from) * Math.min(1, seconds * (to > from ? 6 : 1.6));
      });
      warm.set(m.name, cores);
      return { ...m, load: { ...m.load, cores } };
    });
    return { ...n, machines };
  };
}

/** Put together anew only when something it is made from is another, and drawn many times. */
function once<T>(from: (x: Shown, v: View) => unknown[], make: (x: Shown, v: View) => T): (x: Shown, v: View) => T {
  let last: { from: unknown[]; made: T } | null = null;
  return (x, v) => {
    const now = from(x, v);
    if (!last?.from.every((part, i) => part === now[i])) last = { from: now, made: make(x, v) };
    return last.made;
  };
}
/** What is set, as one text: each answer of the daemon is a new object, and hardly ever says anything else. */
const settingsOf = (s: Status | null): string =>
  JSON.stringify(
    s?.accounts.map((a) => {
      if ("error" in a) return a;
      const { account, size, idleMinutes, maxRunHours, sizes, limit, spent } = a;
      return { account, size, idleMinutes, maxRunHours, sizes, limit, spent: spent.toFixed(2) };
    }) ?? null,
  );

export function makeDrawer(): Drawer {
  const warm = makeWarm();
  const answer = (x: Shown) => [x.status, x.past];
  const nowOf = once(
    (x) => [...answer(x), x.trouble],
    (x) => nowView(x.status, x.past, x.heardAt, x.degrees, x.trouble),
  );
  const machinesOf = once(answer, (x) => machinesView(x.status, x.past, x.heardAt || Date.now()));
  // (a month is gone through a dozen times)
  const learnedOf = once(
    (x) => [x.past, x.waitingCosts, settingsOf(x.status)],
    (x) => suitsOf(x.status, x.past, x.waitingCosts, x.heardAt || Date.now()),
  );
  const usesOf = once(
    (x) => [x.past],
    (x) => usedOf(x.past, x.heardAt || Date.now()),
  );
  const configOf = once(
    (x, v) => [x.status, x.setup, learnedOf(x, v), usesOf(x, v)],
    (x, v) => x.setup && configView(x.status, x.setup, learnedOf(x, v), usesOf(x, v)),
  );
  // (a month of runs is a lot to go through, and hardly changes from one second to the next)
  const historyOf = once(
    (x, v) => [x.past, learnedOf(x, v), v.range, v.day, v.command],
    (x, v) => {
      const { of, most } = learnedOf(x, v);
      return historyView(x.past, v, of.get(most ?? "")?.idle ?? null, x.heardAt || Date.now());
    },
  );
  return {
    draw(s, v, x, now) {
      const accounts = (x.status?.accounts ?? []).filter((a) => "spent" in a);
      const isOld = isLate({ heardAt: x.heardAt, live: x.status?.live === true }, now);
      // (Now has a line of its own for that)
      const spots = drawFrame(s, v, accounts, isOld && v.screen !== "now" ? askingAgain(x.heardAt) : null);
      const lines = x.output?.run === v.run ? (x.output?.lines ?? null) : null;
      if (v.screen === "now") spots.push(...drawNow(s, v, warm(nowOf(x, v), now), lines, now));
      if (v.screen === "machines") spots.push(...drawMachines(s, v, machinesOf(x, v), now, isOld));
      if (v.screen === "history") spots.push(...drawHistory(s, v, historyOf(x, v), now));
      if (v.screen === "config")
        spots.push(...drawConfig(s, v, configOf(x, v), { now, waitingCosts: x.waitingCosts, mistake: x.mistake }));
      return spots;
    },
    isMoving(v, x, now) {
      if (v.screen !== "now") return now - v.openedAt < 1000;
      const n = nowOf(x, v);
      return (
        n.machines.some((m) => m.state === "starting") || n.runs.some((r) => r.state === "runs" || r.state === "waits")
      );
    },
  };
}
