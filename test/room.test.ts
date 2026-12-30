import { expect, test } from "bun:test";
import type { Needs } from "../src/laptop/db.ts";
import { type Asking, type Going, othersOn, type Place, plan, wantOf } from "../src/laptop/room.ts";

// Who gets which machine, who waits, and when another one is started.

const GB = 1e9;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Of a command that ran three times. */
const needs = (cores: number, gb: number, minutes = 5, isKnown = true): Needs => ({
  ...{ cores, ram: gb * GB, ms: minutes * MINUTE, longest: isKnown ? minutes * MINUTE : null, isKnown },
  seat: null,
});
const nothing: Needs = { cores: null, ram: null, ms: null, longest: null, isKnown: false, seat: null };
const large = needs(13.6, 13.5);
const middle = needs(5, 4);
const runs = (n: Needs, minutes = 0, has: Going["has"] = null): Going => ({ needs: n, has, for: minutes * MINUTE });
const place = (o: Partial<Place> = {}): Place => ({
  ...{ name: "m1", cpus: 16, ram: 32 * GB, others: { cores: 0, ram: 0 }, runs: [] },
  ...o,
});
let ids = 0;
const asks = (n: Needs, o: Partial<Asking> = {}): Asking => ({
  ...{ id: `c${++ids}`, waited: 0, may: ["m1"], needs: n },
  ...o,
});
const usual = { after: () => 5 * MINUTE };
/** Where each of them goes, in the order they asked, or null. */
const where = (places: Place[], queue: Asking[], o: Parameters<typeof plan>[2] = usual) => {
  const { give } = plan(places, queue, o);
  return queue.map((q) => give.find((g) => g.id === q.id)?.place ?? null);
};
const only = (places: Place[], q: Asking, o: Parameters<typeof plan>[2] = usual) => plan(places, [q], o).wait[0]!;

test("with room for all, all go at once", () => {
  expect(where([place()], [asks(middle), asks(middle), asks(middle)])).toEqual(["m1", "m1", "m1"]);
});

test("without the memory for it a command waits", () => {
  const full = place({ runs: [runs(needs(2, 20), 1), runs(needs(2, 9), 2)] });
  const w = only([full], asks(middle));
  expect(w).toMatchObject({ nth: 1, place: "m1", lacks: "memory", needs: 4 * GB, free: 3 * GB, ms: 3 * MINUTE });
});

test("processors that are taken make it wait too: two large ones take turns, a large and a middle one don't", () => {
  const busy = place({ runs: [runs(large, 2)] });
  expect(only([busy], asks(large))).toMatchObject({ lacks: "cpus", ms: 3 * MINUTE });
  expect(where([busy], [asks(middle)])).toEqual(["m1"]);
  expect(where([place()], [asks(large), asks(large), asks(middle)])).toEqual(["m1", null, "m1"]);
});

test("one that may go to several machines gets the first with room, in the configuration's order", () => {
  const desk = place({ name: "desk", cpus: 8, ram: 16 * GB });
  const big = place({ name: "big" });
  const may = ["desk", "big"];
  expect(where([big, desk], [asks(middle, { may })])).toEqual(["desk"]);
  const full = { ...desk, runs: [runs(needs(8, 14))] };
  expect(where([full, big], [asks(middle, { may }), asks(middle, { may: ["desk"] })])).toEqual(["big", null]);
});

test("a small one never waits: under 20 s and 2 GB the last three times", () => {
  const full = place({ runs: [runs(large), runs(needs(10, 18))] });
  const small = needs(4, 1.9, 0.3);
  expect(where([full], [asks(small)])).toEqual(["m1"]);
  expect(where([full], [asks({ ...small, longest: null })])).toEqual([null]);
  expect(where([full], [asks({ ...small, ram: 2.1 * GB })])).toEqual([null]);
  expect(where([full], [asks({ ...small, longest: 20 * SECOND })])).toEqual([null]);
  expect(where([full], [asks(nothing, { isNow: true })])).toEqual(["m1"]); // (a shell)
});

test("one that is larger than the machine runs alone", () => {
  const huge = asks(needs(40, 64));
  expect(where([place({ runs: [runs(needs(1, 1), 1)] })], [huge])).toEqual([null]);
  expect(where([place()], [huge, asks(middle)])).toEqual(["m1", null]);
});

test("one that fits passes one that doesn't, but not once that has waited for 2 minutes", () => {
  const busy = place({ runs: [runs(large, 1)] });
  const first = (seconds: number) => asks(large, { waited: seconds * SECOND });
  expect(where([busy], [first(119), asks(middle)])).toEqual([null, "m1"]);
  expect(where([busy], [first(120), asks(middle)])).toEqual([null, null]);
  expect(plan([busy], [first(120), asks(middle)], usual).wait[1]).toMatchObject({ nth: 2, lacks: "turn" });
  // Whoever has waited longest is first, in whatever order they are given.
  expect(where([place()], [asks(large, { waited: 1000 }), asks(large, { waited: 2000 })])).toEqual([null, "m1"]);
  // One that can't go there has nothing to say about it.
  const other = asks(large, { waited: 5 * MINUTE, may: ["o"] });
  expect(where([busy, place({ name: "o", runs: [runs(large)] })], [other, asks(middle)])).toEqual([null, "m1"]);
});

test("a command that nobody knows gets a quarter of the machine, and one with --cpus as many cores as it says", () => {
  const m = { cpus: 16, ram: 32 * GB };
  expect(wantOf({ needs: nothing }, m)).toEqual({ cores: 4, ram: 8 * GB });
  expect(wantOf({ needs: nothing, cpus: 2 }, m)).toEqual({ cores: 2, ram: 8 * GB });
  expect(wantOf({ needs: large, cpus: 8 }, m)).toEqual({ cores: 8, ram: 13.5 * GB });
  expect(wantOf({ needs: needs(40, 64) }, m)).toEqual({ cores: 16, ram: 32 * GB });
  expect(
    where(
      [place()],
      [1, 2, 3, 4, 5].map(() => asks(nothing)),
    ),
  ).toEqual(["m1", "m1", "m1", "m1", null]);
});

test("in its first minute a run counts for what it is known to need, then for what it uses and a fifth", () => {
  const has = { cores: 1, ram: GB };
  const free = (r: Going) => {
    const all = place({ runs: [r, runs(needs(1, 20))] });
    return Math.round(only([all], asks(needs(1, 31))).free / 1e8) / 10;
  };
  expect(free(runs(nothing, 0.9, has))).toBe(4); // (a quarter of the machine)
  expect(free(runs(nothing, 1, has))).toBe(10.8);
  expect(free(runs(nothing, 0.5, { cores: 1, ram: 9 * GB }))).toBe(3); // (more than anybody thought)
  // What this very command had before it will have again, however little it has so far.
  expect(free(runs(needs(2, 6), 3, has))).toBe(6);
  expect(free(runs(needs(2, 6, 5, false), 3, has))).toBe(10.8); // (that was only usual for its kind)
  const cores = place({ runs: [runs(large, 2, { cores: 5, ram: 13 * GB })] });
  expect(where([cores], [asks(large)])).toEqual(["m1"]); // (it doesn't need its processors any more)
});

test("on a machine whose cores are all busy nobody counts for less than he needs: nothing runs faster than it can", () => {
  // Fourteen cores are wanted by one and five by the other, and they share the sixteen there are.
  const has = (cores: number) => ({ cores, ram: GB });
  const full = place({ runs: [runs(large, 3, has(11)), runs(middle, 3, has(4.5))] });
  expect(where([full], [asks(middle)])).toEqual(["m1"]); // (23.6 of 24)
  const fuller = place({ runs: [...full.runs, runs(nothing, 3, has(0.4))] });
  expect(only([fuller], asks(middle))).toMatchObject({ lacks: "cpus" }); // (one that nobody knows wants a quarter)
  // With cores to spare it is what they use that counts.
  const idle = place({ runs: [runs(large, 3, has(3)), runs(middle, 3, has(1)), runs(nothing, 3, has(0.4))] });
  expect(where([idle], [asks(middle), asks(middle)])).toEqual(["m1", "m1"]);
});

test("how long it would wait goes by what runs, and by who is before it", () => {
  const p = place({ runs: [runs(large, 4)] });
  const { wait } = plan([p], [asks(large, { waited: 2 }), asks(large, { waited: 1 }), asks(large)], usual);
  expect(wait.map((w) => [w.nth, w.ms])).toEqual([
    [1, 1 * MINUTE],
    [2, 6 * MINUTE],
    [3, 11 * MINUTE],
  ]);
  // Known to nobody: as long again as so far.
  const unknown = { ...large, ms: null };
  expect(only([place({ runs: [runs(unknown, 10)] })], asks(large)).ms).toBe(10 * MINUTE);
});

test("a run that goes on for longer than usual is nearly over for a while, and doesn't begin anew", () => {
  // It takes ten minutes as a rule.
  const left = (minutes: number) => {
    const p = place({ runs: [runs(needs(13.6, 13.5, 10), minutes)] });
    return Math.round((only([p], asks(large)).ms! / MINUTE) * 100) / 100;
  };
  expect([4, 9, 9.99, 10.02, 11].map(left)).toEqual([6, 1, 1, 1, 1]); // (a tenth of it at least)
  expect([13, 20, 40].map(left)).toEqual([3, 10, 30]); // (and then as long again as it is over)
  const p = place({ runs: [runs(needs(13.6, 13.5, 10), 10.1)] });
  expect(plan([p], [asks(large, { waited: 9 * MINUTE, starts: ["work"] })], usual).start).toBeNull();
});

test("one that needs all of the machine isn't kept waiting by small ones that come and go, nor by an open shell", () => {
  const desk = (r: Going[]) => place({ cpus: 8, ram: 8 * GB, others: { cores: 0.5, ram: 0 }, runs: r });
  const whole = (minutes: number) => asks(needs(6, 13.5, 2), { waited: minutes * MINUTE });
  const small = needs(1, 0.4, 0.2);
  const shell: Going = { needs: { ...nothing, cores: 0, ram: 0 }, has: { cores: 0, ram: 8e6 }, for: 20 * MINUTE };
  expect(where([desk([shell])], [whole(0)])).toEqual(["m1"]);
  expect(where([desk([runs(small), runs(small, 0.1), shell])], [whole(0)])).toEqual(["m1"]);
  expect(where([desk([runs(needs(1, 0.4, 3))])], [whole(9)])).toEqual([null]); // (that one takes minutes: it isn't small)
  // Two of them don't go together because of that.
  expect(where([desk([shell])], [whole(1), whole(0)])).toEqual(["m1", null]);
});

test("a command that uses all the CPUs there are needs more on a larger machine, and less on a smaller one", () => {
  // As measured: on 4 CPUs 3.5 cores and 3.2 GB, on 16 of them 13.6 cores and 13.5 GB.
  const on4: Needs = { ...needs(3.5, 3.2), seat: 4 };
  const want = (n: Needs, cpus: number, more: { cpus?: number } = {}) => {
    const { cores, ram } = wantOf({ needs: n, ...more }, { cpus, ram: 64 * GB });
    return [Math.round(cores * 10) / 10, Math.round((ram / GB) * 10) / 10];
  };
  expect(want(on4, 16)).toEqual([14, 12.8]);
  expect(want({ ...needs(13.6, 13.5), seat: 16 }, 8)).toEqual([6.8, 6.8]);
  expect(want({ ...needs(1, 6), seat: null }, 4)).toEqual([1, 6]); // (one that doesn't has what it has)
  // With --cpus it is the same wherever it runs.
  expect(want(on4, 16, { cpus: 4 })).toEqual([4, 3.2]);
  const cloud = place();
  expect(where([cloud], [asks(on4), asks(on4), asks(on4)])).toEqual(["m1", null, null]);
});

test("another machine is started for one that has waited a minute and would wait five more", () => {
  const start = (waited: number, more: number, q: Partial<Asking> = {}, after = 5 * MINUTE) => {
    const p = place({ runs: [runs({ ...large, ms: MINUTE + more }, 1)] });
    return plan([p], [asks(large, { waited, starts: ["work"], ...q })], { after: () => after }).start;
  };
  expect(start(MINUTE, 5 * MINUTE)).toEqual({ account: "work", ms: 5 * MINUTE });
  expect(start(59 * SECOND, 5 * MINUTE)).toBeNull();
  expect(start(MINUTE, 5 * MINUTE - SECOND)).toBeNull();
  expect(start(MINUTE, 5 * MINUTE - SECOND, {}, MINUTE)).not.toBeNull();
  expect(start(MINUTE, 5 * MINUTE, { starts: [] })).toBeNull();
  expect(start(MINUTE, 5 * MINUTE, { starts: ["other", "work"] })?.account).toBe("other");
  // Not while a machine that is up has room for it.
  const two = [place({ runs: [runs(large)] }), place({ name: "m2" })];
  const q = asks(large, { waited: 9 * MINUTE, may: ["m1", "m2"], starts: ["work"] });
  expect(plan(two, [q], usual)).toMatchObject({ give: [{ place: "m2" }], start: null });
  // The first of those who wait may have nobody to start one for him.
  const p = place({ runs: [runs(large)] });
  const both = [asks(large, { waited: 9 * MINUTE }), asks(large, { waited: 8 * MINUTE, starts: ["work"] })];
  expect(plan([p], both, usual).start?.account).toBe("work");
});

test("what else a machine of one's own does counts, but doesn't keep a command waiting for ever", () => {
  const game = place({ others: { cores: 6, ram: 20 * GB } });
  const q = (waited: number, starts: string[] = []) => asks(large, { waited, starts });
  expect(where([game], [asks(middle)])).toEqual(["m1"]);
  expect(only([game], q(0))).toMatchObject({ lacks: "memory", free: 12 * GB, ms: 2 * MINUTE });
  expect(where([game], [q(2 * MINUTE)])).toEqual(["m1"]);
  // Nobody knows how long that goes on, so a machine in the cloud is worth it, if there may be one.
  expect(plan([game], [q(MINUTE, ["work"])], usual).start).toEqual({ account: "work", ms: null });
  expect(where([game], [q(2 * MINUTE, ["work"])])).toEqual([null]);
  // What every desktop does at any time isn't worth a word.
  const quiet = { ...game, others: { cores: 1, ram: 5 * GB } };
  expect(where([quiet], [asks(needs(16, 32))])).toEqual(["m1"]);
});

test("what others have of a machine: the cores they leave, and memory that can't be had though the container may", () => {
  // heatpipe may have 8 of the 16 CPUs and 16 of the 32 GB there, and has 3 GB of them at the moment.
  const load = (others: number, gbFree: number) => ({
    ...{ cores: Array.from({ length: 8 }, () => 0), ram: 3 * GB, ramOf: 16 * GB },
    whole: { cpus: 16, others, ramFree: gbFree * GB },
  });
  expect(othersOn(load(1, 25))).toEqual({ cores: 0, ram: 0 });
  expect(othersOn(load(8, 13))).toEqual({ cores: 0, ram: 0 }); // (they fit beside it)
  expect(othersOn(load(12, 5))).toEqual({ cores: 4, ram: 8 * GB });
  expect(othersOn({ ...load(12, 5), whole: undefined })).toEqual({ cores: 0, ram: 0 });
});

test("a machine that nobody knows the size of takes whatever comes", () => {
  const unknown = place({ isUnknown: true, cpus: 0, ram: 0, runs: [runs(large), runs(large)] });
  expect(where([unknown], [asks(large), asks(nothing)])).toEqual(["m1", "m1"]);
});

/** The same numbers again for the same seed. */
function dice(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { next, among: <T>(all: T[]): T => all[Math.floor(next() * all.length)]! };
}
test("whatever comes: memory isn't promised twice, nobody is passed after 2 minutes, and everybody goes in the end", () => {
  let waits = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const d = dice(seed);
    const names = ["a", "b", "c"].slice(0, 1 + Math.floor(d.next() * 3));
    const places = names.map((name): Place => {
      return place({ name, cpus: d.among([4, 8, 16]), ram: d.among([8, 16, 32]) * GB });
    });
    type Job = Asking & { at: number; takes: number };
    const jobs = Array.from({ length: 12 }, (_, i): Job => {
      const known = d.next() < 0.8;
      const n = known ? needs(d.next() * 20, d.next() * 40, d.next() * 6, d.next() < 0.7) : nothing;
      const may = names.filter(() => d.next() < 0.7);
      return {
        ...asks(n, { may: may.length > 0 ? may : [names[0]!], id: `j${i}` }),
        ...{ at: Math.floor(d.next() * 10) * MINUTE, takes: (n.ms ?? 2 * MINUTE) * (0.5 + d.next()) },
      };
    });
    let [now, waiting] = [0, [] as Job[]];
    const going: { job: Job; at: number; place: string }[] = [];
    const isSmall = (j: Job) => j.needs.isKnown && j.needs.ms! < 20 * SECOND && j.needs.ram! < 2 * GB;
    for (; now < 24 * 60 * MINUTE; now += 10 * SECOND) {
      for (const g of going.filter((g) => g.at + g.job.takes <= now)) going.splice(going.indexOf(g), 1);
      waiting.push(...jobs.filter((j) => j.at === now));
      if (waiting.length === 0 && going.length === 0 && jobs.every((j) => j.at < now)) break;
      if (waiting.length === 0) continue;
      const at = places.map((p) => ({
        ...p,
        runs: going.filter((g) => g.place === p.name).map((g) => ({ needs: g.job.needs, has: null, for: now - g.at })),
      }));
      const queue = waiting.map((j) => ({ ...j, waited: now - j.at }));
      const got = plan(at, queue, usual);
      expect(plan(at, queue, usual)).toEqual(got);
      expect([...got.give, ...got.wait].map((x) => x.id).toSorted()).toEqual(queue.map((q) => q.id).toSorted());
      for (const { id, place } of got.give) {
        const job = waiting.find((j) => j.id === id)!;
        const passed = queue.filter((q) => q.waited >= 2 * MINUTE && q.at < job.at && q.may.includes(place));
        if (!isSmall(job)) expect(passed.filter((q) => got.wait.some((w) => w.id === q.id))).toEqual([]);
        going.push({ job, at: now, place });
      }
      waiting = waiting.filter((j) => !got.give.some((g) => g.id === j.id));
      waits += waiting.length;
      for (const p of places) {
        const there = going.filter((g) => g.place === p.name && !isSmall(g.job));
        const promised = there.reduce((sum, g) => sum + wantOf(g.job, p).ram, 0);
        if (there.length > 1) expect(promised).toBeLessThanOrEqual(p.ram * (1 + 1e-9));
      }
    }
    expect([waiting.length, going.length]).toEqual([0, 0]);
  }
  expect(waits).toBeGreaterThan(1000); // (or this would have shown nothing)
}, 20_000);
