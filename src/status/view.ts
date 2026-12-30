import type { Range } from "./past.ts";

// What a person has chosen, and what a key or a click changes about it.

export type Screen = "now" | "machines" | "history" | "config";
export const SCREENS: [Screen, string][] = [
  ["now", "Now"],
  ["machines", "Machines"],
  ["history", "History"],
  ["config", "Config"],
];
/** A question on the page, and what a `y` does. `force`: it has been said what that ends. */
export type Asking = { what: "stop" | "down"; id: string; text: string; force: boolean };
export type View = {
  screen: Screen;
  range: Range;
  /** What is chosen: a run by its id, a machine by its name (the first one without it), a command by its key, a day by its start. */
  run: string | null;
  /** The chosen run's output is shown. */
  open: boolean;
  machine: string | null;
  command: string | null;
  day: number | null;
  /** What of the configuration: an account, a project or the laptop, by its id. Null: the one that is shown first. */
  setup: string | null;
  asking: Asking | null;
  /** The core the mouse is on. */
  over: { x: number; y: number; machine: string; core: number } | null;
  /** What came of something, or with `goesOn` what is being done until there is an answer. */
  said: { text: string; at: number; goesOn?: true } | null;
  /** When this screen was. */
  openedAt: number;
};
export const firstView = (now: number): View => ({
  ...{ screen: "now", range: 7, run: null, open: false, machine: null, command: null, day: null, setup: null },
  ...{ asking: null, over: null, said: null, openedAt: now },
});

export type Key = { name: string } | { click: { x: number; y: number } } | { over: { x: number; y: number } };
/** `open`: a file of the configuration. `turn`: heatpipe on or off, whichever it isn't. */
export type Do =
  | { quit: true }
  | { stop: string }
  | { down: string; force: boolean }
  | { shell: string }
  | { open: string }
  | { turn: true }
  | null;
/** What is where on the sheet, from the top. Of a list that is longer than the sheet, what isn't seen is there without a size.
 * What can be done with it goes with it: to stop a run or delete a machine, as the question that is asked first, and to look into
 * the folder of one that failed. */
export type Spot = { x: number; y: number; w: number; h: number } & {
  is:
    | { tab: Screen }
    | { run: string; stop?: string; shell?: true }
    | { machine: string; down?: string }
    | { command: string }
    | { day: number }
    | { core: [machine: string, core: number] }
    | { setup: string; isOn: boolean }
    | { open: string };
};
const under = (spots: Spot[], { x, y }: { x: number; y: number }, what: (s: Spot["is"]) => boolean) =>
  spots.findLast((s) => what(s.is) && x >= s.x && x < s.x + s.w && y >= s.y && y < s.y + s.h)?.is;

/** One further along a list, or its end if nothing of it is chosen yet. */
function step<T>(list: T[], chosen: T | null, by: 1 | -1): T | null {
  const at = chosen === null ? -1 : list.indexOf(chosen);
  if (at < 0) return (by === 1 ? list[0] : list.at(-1)) ?? null;
  return list[Math.min(list.length - 1, Math.max(0, at + by))]!;
}

export function press(v: View, k: Key, spots: Spot[], now: number): { view: View; act: Do } {
  const same = (change: Partial<View> = {}, act: Do = null) => ({ view: { ...v, ...change }, act });
  const open = (screen: Screen) => (screen === v.screen ? same() : same({ screen, openedAt: now, over: null }));

  if (v.asking && !("over" in k)) {
    const { what, id, force } = v.asking;
    const isYes = "name" in k && k.name === "y";
    return same({ asking: null }, isYes ? (what === "stop" ? { stop: id } : { down: id, force }) : null);
  }
  if ("over" in k) {
    const core = under(spots, k.over, (s) => "core" in s);
    return same({ over: core && "core" in core ? { ...k.over, machine: core.core[0], core: core.core[1] } : null });
  }
  if ("click" in k) {
    const on = under(spots, k.click, (s) => !("core" in s));
    if (!on || "core" in on) return same();
    if ("tab" in on) return open(on.tab);
    if ("open" in on) return same({}, { open: on.open });
    if ("setup" in on) return same({ setup: on.setup });
    if ("machine" in on) return same({ machine: on.machine });
    if ("run" in on) return same(on.run === v.run ? { run: null, open: false } : { run: on.run });
    if ("command" in on) return same({ command: on.command === v.command ? null : on.command });
    return same({ day: on.day === v.day ? null : on.day });
  }

  const { name } = k;
  if (name === "q") return same({}, { quit: true });
  if (name === "t") return same({}, { turn: true });
  if (/^[1-4]$/.test(name)) return open(SCREENS[Number(name) - 1]![0]);
  if (name === "tab") return open(SCREENS[(SCREENS.findIndex(([s]) => s === v.screen) + 1) % SCREENS.length]![0]);
  if (name === "escape") return same(v.open ? { open: false } : { run: null, command: null, day: null });
  const by = name === "down" || name === "j" ? 1 : name === "up" || name === "k" ? -1 : null;
  if (by) {
    if (v.screen === "now")
      return same({
        run: step(
          spots.flatMap(({ is }) => ("run" in is ? [is.run] : [])),
          v.run,
          by,
        ),
      });
    if (v.screen === "history")
      return same({
        command: step(
          spots.flatMap(({ is }) => ("command" in is ? [is.command] : [])),
          v.command,
          by,
        ),
      });
    if (v.screen === "config") {
      const all = spots.flatMap(({ is }) => ("setup" in is ? [is] : []));
      const isOn = all.find((is) => is.isOn)?.setup ?? null; // (one that is gone by now isn't)
      return same({
        setup: step(
          all.map((is) => is.setup),
          isOn,
          by,
        ),
      });
    }
    const machines = spots.flatMap(({ is }) => ("machine" in is ? [is.machine] : []));
    const chosen = v.machine !== null && machines.includes(v.machine) ? v.machine : (machines[0] ?? null);
    return same({ machine: step(machines, chosen, by) });
  }
  if (v.screen === "now") {
    if (name === "return") return same({ open: v.run !== null && !v.open });
    const run = spots.map(({ is }) => is).find((is) => "run" in is && is.run === v.run);
    if (!run || !("run" in run)) return same();
    if (name === "x" && run.stop) return same({ asking: { what: "stop", id: run.run, text: run.stop, force: false } });
    if (name === "s" && run.shell) return same({}, { shell: run.run });
  }
  if (v.screen === "machines" && name === "d") {
    const all = spots.flatMap(({ is }) => ("machine" in is ? [is] : []));
    const m = all.find((is) => is.machine === v.machine) ?? all[0];
    if (m?.down)
      return same({ machine: m.machine, asking: { what: "down", id: m.machine, text: m.down, force: false } });
  }
  if (v.screen === "config" && name === "e") {
    const file = spots.map(({ is }) => is).find((is) => "open" in is);
    if (file && "open" in file) return same({}, { open: file.open });
  }
  if (v.screen === "history") {
    if (name === "r") return same({ range: v.range === 7 ? 30 : 7, day: null, openedAt: now });
    if (name === "left" || name === "right") {
      const days = spots.flatMap(({ is }) => ("day" in is ? [is.day] : []));
      return same({ day: v.day === null ? (days.at(-1) ?? null) : step(days, v.day, name === "right" ? 1 : -1) });
    }
  }
  return same();
}
