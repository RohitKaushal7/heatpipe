import type { Past } from "../laptop/db.ts";
import type { Status } from "../laptop/messages.ts";
import { drawFrame } from "./frame.ts";
import { drawNow } from "./now.ts";
import type { Sheet } from "./sheet.ts";
import type { Spot, View } from "./view.ts";
import { type NowView, nowView } from "./views.ts";

/** Everything the page is drawn from. */
export type Shown = {
  /** What the daemon said last, and when. */
  status: Status | null;
  heardAt: number;
  past: Past;
  degrees: number | null;
  /** The end of what a run printed. No lines: that wasn't kept. */
  output: { run: string; lines: string[] | null } | null;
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

export function makeDrawer(): Drawer {
  const warm = makeWarm();
  let made: { from: Shown["status"]; past: Past; n: NowView } | null = null;
  /** Put together once for each answer, and drawn many times. */
  const nowOf = (x: Shown): NowView => {
    if (made?.from !== x.status || made.past !== x.past)
      made = { from: x.status, past: x.past, n: nowView(x.status, x.past, x.heardAt, x.degrees) };
    return made.n;
  };
  return {
    draw(s, v, x, now) {
      const accounts = (x.status?.accounts ?? []).filter((a) => "spent" in a);
      const spots = drawFrame(s, v, accounts, now);
      const lines = x.output?.run === v.run ? (x.output?.lines ?? null) : null;
      if (v.screen === "now") spots.push(...drawNow(s, v, warm(nowOf(x), now), lines, now));
      return spots;
    },
    isMoving(v, x, now) {
      if (v.screen !== "now") return now - v.openedAt < 1000;
      const n = nowOf(x);
      return (
        n.machines.some((m) => m.state === "starting") || n.runs.some((r) => r.state === "runs" || r.state === "waits")
      );
    },
  };
}
