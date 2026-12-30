import { type Asking, type Options, type Place, type Plan, plan, type Waits } from "./room.ts";

// The commands that wait for room on a machine. By the rules in room.ts, looked at again whenever something may have changed.

/** Under so long nobody is told that he waits, and then not more often than once a minute. */
const MOMENT = 1000;

/** `since`: when it first asked, as Date.now() counts. It keeps its place by that, also with the next daemon. `where`: which machines it may
 * go to and which accounts could start one for it, asked at every look. */
export type Waiter = Omit<Asking, "waited" | "may" | "starts"> & {
  since: number;
  where(): Pick<Asking, "may" | "starts">;
};
type On = {
  say(line: string): void;
  /** It has this machine now. What it needs is taken from there before anybody else is looked at. */
  take(place: string): void;
};
type Entry = Waiter & On & { done(place: string): void; cameAt: number; told: { nth: number; at: number } | null };
export type Queue = ReturnType<typeof makeQueue>;

const gb = (bytes: number) => {
  const n = bytes / 2 ** 30;
  return n >= 10 ? Math.round(n) : Number(n.toFixed(1));
};
/** Why there is no room, for somebody who asks beforehand. */
export function whyNoRoom(w: Pick<Waits, "lacks" | "needs" | "free">): string {
  if (w.lacks === "cpus") return "its CPUs are busy";
  return w.lacks === "turn"
    ? "others have waited longer"
    : `${gb(w.free)} GB free, and it needs about ${gb(w.needs)} GB`;
}
/** "2nd". */
export const nth = (n: number) => `${n}${["th", "st", "nd", "rd"][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] ?? "th"}`;
export function howLong(ms: number): string {
  return ms < 60_000 ? "less than a minute" : `about ${Math.round(ms / 60_000)} min`;
}
/** What a command that waits is told. */
export function lineFor(w: Waits, machine: string): string {
  const why = {
    memory: `for room on ${machine}: needs about ${gb(w.needs)} GB, ${gb(w.free)} GB free`,
    cpus: `for room on ${machine}: its CPUs are busy`,
    turn: `for its turn on ${machine}`,
  }[w.lacks];
  return `waiting ${why}. ${nth(w.nth)} in line${w.ms === null ? "" : `, ${howLong(w.ms)}`}`;
}

export function makeQueue(o: {
  /** The machines that are up, with what runs there at this moment. */
  places(): Place[];
  now(): number;
  /** What a person calls a machine. */
  label(place: string): string;
  options: Options;
  /** It would be worth it that this account starts one more machine. Said at every look, for as long as it is. */
  start?(account: string, ms: number | null): void;
}) {
  const all = new Map<string, Entry>();
  let last: Plan["wait"] = [];
  let looking: Timer | null = null;

  const asking = (now: number) =>
    [...all.values()].map(({ id, needs, cpus, isNow, since, where }): Asking => {
      return { ...where(), id, needs, cpus, isNow, waited: Math.max(0, now - since) };
    });
  function look(): void {
    if (looking) clearTimeout(looking);
    looking = null;
    last = [];
    if (all.size === 0) return;
    const now = o.now();
    const { give, wait, start } = plan(o.places(), asking(now), o.options);
    for (const { id, place } of give) {
      const e = all.get(id)!;
      all.delete(id);
      e.take(place);
      e.done(place);
    }
    last = wait;
    for (const w of wait) {
      const e = all.get(w.id)!;
      if (
        !w.place ||
        (e.told ? w.nth === e.told.nth || now - e.told.at < (o.options.minute ?? 60_000) : now - e.cameAt < MOMENT)
      )
        continue;
      e.told = { nth: w.nth, at: now };
      e.say(lineFor(w, o.label(w.place)));
    }
    if (start) o.start?.(start.account, start.ms);
  }
  return {
    look,
    /** Resolves with the machine it gets. Those that come at the same moment are looked at together, in their order. */
    wait(w: Waiter, on: On): Promise<string> {
      const { promise, resolve: done } = Promise.withResolvers<string>();
      all.set(w.id, { ...w, ...on, done, cameAt: o.now(), told: null });
      looking ??= setTimeout(look, 0);
      return promise;
    },
    leave(id: string): void {
      if (all.delete(id)) looking ??= setTimeout(look, 0);
    },
    /** How it stands with one that waits. Null if it doesn't. */
    of: (id: string): Waits | null => (all.has(id) ? (last.find((w) => w.id === id) ?? null) : null),
    /** How it would stand with one that asks now, on this machine. Null: it would go at once. */
    would(w: Omit<Asking, "id" | "waited" | "may">, place: Place): Waits | null {
      const one: Asking = { ...w, id: "would", waited: 0, may: [place.name] };
      return plan([place], [...asking(o.now()), one], o.options).wait.find((x) => x.id === "would") ?? null;
    },
    has: (id: string): boolean => all.has(id),
    get size() {
      return all.size;
    },
  };
}
