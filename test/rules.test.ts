import { expect, test } from "bun:test";
import { isExtra, type MachineEntry, type Seen, verdict } from "../src/laptop/rules.ts";

const MIN = 60_000;
const NOW = Date.parse("2027-01-15T12:00:00Z");
const TIMES = { idle: 10 * MIN, grace: 0 };
const ago = (minutes: number) => NOW - minutes * MIN;

const entry = (e: Partial<MachineEntry> = {}): MachineEntry => ({
  name: "heatpipe-abcdef",
  account: "work",
  tag: "heatpipe-12345678",
  id: "1",
  address: "192.0.2.1",
  hostKey: "ssh-ed25519 AAAA",
  size: "c-16",
  price: 0.5,
  region: "blr1",
  madeAt: ago(120),
  state: "up",
  heard: { at: ago(0), inUse: false, usedAt: ago(0) },
  savingAt: null,
  image: null,
  matchedAt: ago(0),
  refused: null,
  ...e,
});
const seen = (s: Partial<Seen> = {}): Seen => ({ cloud: "on", runner: null, silentFor: 0, imageReady: false, ...s });
const says = (e: Partial<MachineEntry>, s: Partial<Seen>, o = TIMES) => verdict(entry(e), seen(s), NOW, o);
const silent = 3 * MIN;

test("an unreachable cloud never deletes or forgets", () => {
  for (const state of ["starting", "up", "saving", "maybe"] as const)
    expect(
      says(
        { state, madeAt: ago(9999), savingAt: ago(9999), heard: { at: ago(9999), inUse: false, usedAt: ago(9999) } },
        { cloud: "unreachable", silentFor: 9999 * MIN, imageReady: true },
      ),
    ).toBe("keep");
});

test("a machine the cloud no longer has is forgotten", () => {
  for (const state of ["starting", "up", "saving"] as const)
    expect(says({ state }, { cloud: "absent", silentFor: silent })).toBe("forget");
});

test("a machine the cloud doesn't know isn't forgotten while its runner answers, or may still", () => {
  expect(says({}, { cloud: "absent", runner: { inUse: false, idleFor: 600 * MIN }, silentFor: silent })).toBe("keep");
  expect(says({}, { cloud: "absent", silentFor: 0.4 * MIN })).toBe("keep");
  expect(says({}, { cloud: "absent", silentFor: 0.5 * MIN })).toBe("forget");
});

test("a cloud that doesn't accept the token never deletes or forgets", () => {
  for (const state of ["starting", "up", "saving", "maybe"] as const)
    expect(says({ state, madeAt: ago(9999), heard: null }, { cloud: "denied", silentFor: 9999 * MIN })).toBe("keep");
});

test("a machine made less than 2 minutes ago, which the cloud's lists may not show yet, isn't forgotten", () => {
  for (const state of ["starting", "up", "saving"] as const) {
    expect(says({ state, madeAt: ago(1.9) }, { cloud: "absent", silentFor: silent })).toBe("keep");
    expect(says({ state, madeAt: ago(2) }, { cloud: "absent", silentFor: silent })).toBe("forget");
  }
});

test("one that may still turn up is remembered for an hour, and deleted if it does", () => {
  expect(says({ state: "maybe", id: null, madeAt: ago(59.9) }, { cloud: "absent" })).toBe("keep");
  expect(says({ state: "maybe", id: null, madeAt: ago(60) }, { cloud: "absent" })).toBe("forget");
  // One whose delete got no answer had an id, and then the cloud's word is enough.
  expect(says({ state: "maybe", id: "7", madeAt: ago(3) }, { cloud: "absent" })).toBe("forget");
  expect(says({ state: "maybe", madeAt: ago(1) }, { cloud: "on" })).toBe("delete");
  expect(says({ state: "maybe", madeAt: ago(1) }, { cloud: "off" })).toBe("delete");
});

test("one being saved stays until its image is there, or for 15 minutes, switched off or not", () => {
  for (const cloud of ["on", "off"] as const) {
    expect(says({ state: "saving", savingAt: ago(14.9) }, { cloud })).toBe("keep");
    expect(says({ state: "saving", savingAt: ago(15) }, { cloud })).toBe("delete");
    expect(says({ state: "saving", savingAt: ago(1) }, { cloud, imageReady: true })).toBe("delete");
  }
});

test("a switched-off machine goes at once", () => {
  expect(says({}, { cloud: "off" })).toBe("delete");
  expect(says({ state: "starting", madeAt: ago(1), heard: null }, { cloud: "off" })).toBe("delete");
});

test("a runner that answers decides: 10 minutes after the last use, never in use", () => {
  expect(says({}, { runner: { inUse: false, idleFor: 9.9 * MIN } })).toBe("keep");
  expect(says({}, { runner: { inUse: false, idleFor: 10 * MIN } })).toBe("delete");
  expect(says({}, { runner: { inUse: true, idleFor: 600 * MIN } })).toBe("keep");
});

test("a runner that says it is in use is kept, however old everything else looks", () => {
  const old = { at: ago(540), inUse: false, usedAt: ago(600) };
  expect(says({ madeAt: ago(2000), heard: old }, { runner: { inUse: true, idleFor: 0 }, silentFor: 0 })).toBe("keep");
});

test("a runner that has been silent for less than 2 minutes is asked again first", () => {
  const e = { heard: { at: ago(500), inUse: false, usedAt: ago(500) } };
  expect(says(e, { silentFor: 1.9 * MIN })).toBe("keep");
  expect(says(e, { silentFor: 2 * MIN })).toBe("delete");
});

test("one that never answered goes 15 minutes after it was made", () => {
  expect(says({ state: "starting", heard: null, madeAt: ago(14.9) }, { silentFor: silent })).toBe("keep");
  expect(says({ state: "starting", heard: null, madeAt: ago(15) }, { silentFor: silent })).toBe("delete");
});

test("silent and idle when last heard: 10 minutes after the last use", () => {
  expect(says({ heard: { at: ago(3), inUse: false, usedAt: ago(9.9) } }, { silentFor: silent })).toBe("keep");
  expect(says({ heard: { at: ago(3), inUse: false, usedAt: ago(10) } }, { silentFor: silent })).toBe("delete");
});

test("a Wi-Fi outage during a run costs nothing: silent and in use when last heard is kept for an hour", () => {
  const heard = (m: number) => ({ heard: { at: ago(m), inUse: true, usedAt: ago(m) } });
  expect(says(heard(25), { silentFor: 25 * MIN })).toBe("keep");
  expect(says(heard(59.9), { silentFor: 59.9 * MIN })).toBe("keep");
  expect(says(heard(60), { silentFor: 60 * MIN })).toBe("delete");
});

test("the check waits 2 minutes longer than the daemon, everywhere", () => {
  const o = { idle: 10 * MIN, grace: 2 * MIN };
  const late: [number, Partial<MachineEntry>, Partial<Seen>][] = [
    [10, {}, { runner: { inUse: false, idleFor: 11.9 * MIN } }],
    [10, { heard: { at: ago(3), inUse: false, usedAt: ago(11.9) } }, { silentFor: silent }],
    [15, { heard: null, madeAt: ago(16.9) }, { silentFor: silent }],
    [15, { state: "saving", savingAt: ago(16.9) }, {}],
    [60, { heard: { at: ago(61.9), inUse: true, usedAt: ago(61.9) } }, { silentFor: 61 * MIN }],
  ];
  for (const [, e, s] of late) {
    expect(says(e, s)).toBe("delete");
    expect(says(e, s, o)).toBe("keep");
  }
});

test("the clock jumps 3 h ahead: a machine whose runner says in use is kept", () => {
  const e = entry({ heard: { at: NOW, inUse: true, usedAt: NOW } });
  expect(verdict(e, seen({ runner: { inUse: true, idleFor: 0 } }), NOW + 180 * MIN, TIMES)).toBe("keep");
});

test("the clock jumps 3 h back: an idle machine still goes, by the runner's own count", () => {
  const e = entry({ madeAt: NOW, heard: { at: NOW, inUse: false, usedAt: NOW } });
  expect(verdict(e, seen({ runner: { inUse: false, idleFor: 10 * MIN } }), NOW - 180 * MIN, TIMES)).toBe("delete");
});

test("the clock jumps back and the runner is silent: the wait counts from the silence, so it isn't for ever", () => {
  const before = NOW - 180 * MIN;
  const used = entry({ madeAt: NOW, heard: { at: NOW, inUse: true, usedAt: NOW } });
  expect(verdict(used, seen({ silentFor: 59 * MIN }), before, TIMES)).toBe("keep");
  expect(verdict(used, seen({ silentFor: 60 * MIN }), before, TIMES)).toBe("delete");
  const never = entry({ madeAt: NOW, heard: null, state: "starting" });
  expect(verdict(never, seen({ silentFor: 14 * MIN }), before, TIMES)).toBe("keep");
  expect(verdict(never, seen({ silentFor: 15 * MIN }), before, TIMES)).toBe("delete");
});

test("one that was seen without tags, as it is while the cloud deletes it, is forgotten as soon as it is gone", () => {
  expect(says({ bareAt: ago(0.1), madeAt: ago(0.5) }, { cloud: "absent", silentFor: 0 })).toBe("forget");
  expect(says({ bareAt: ago(0.1) }, { cloud: "absent", runner: { inUse: true, idleFor: 0 } })).toBe("keep");
});

test("one that has let us in is there, whatever the cloud says, also while it is still being set up", () => {
  const long = { cloud: "absent", silentFor: 60 * MIN } as const;
  for (const state of ["up", "starting"] as const) {
    expect(says({ state, madeAt: ago(60) }, { ...long, letIn: true })).toBe("keep");
    expect(says({ state, madeAt: ago(60) }, long)).toBe("forget");
  }
});

test("which machine is the extra one follows from the record: any that is there while an older one of its account is", () => {
  const o = { now: NOW, maxRun: 6 * 60 * MIN };
  const m = (name: string, minutes: number, e: Partial<MachineEntry> = {}) =>
    entry({ name, madeAt: ago(minutes), ...e });
  const [first, second, third] = [m("a", 90), m("b", 60), m("c", 5, { state: "starting" })] as const;
  const all = [third, first, second];
  const extras = (list: MachineEntry[]) => list.filter((e) => isExtra(e, list, o)).map((e) => e.name);
  expect(extras(all)).toEqual(["c", "b"]);
  expect(extras([second, third])).toEqual(["c"]); // (the first is gone, so the second takes its place)
  expect(extras([third])).toEqual([]);
  // One that is on its way out is nobody's first, and another account's is nothing to this one.
  for (const state of ["saving", "maybe"] as const) expect(extras([m("a", 90, { state }), second])).toEqual([]);
  expect(extras([m("a", 90, { account: "other" }), second])).toEqual([]);
  // One that is too old for another run only finishes what it has: the next one was made to take over.
  expect(extras([m("a", 16 * 60), second])).toEqual(["b"]);
  expect(extras([m("a", 17.5 * 60), second])).toEqual([]);
  // Nor is one that is silent, or that can't be deleted: no command goes there. By what the record says, whoever reads it when.
  const heard = (minutes: number) => ({ heard: { at: ago(minutes), inUse: true, usedAt: ago(minutes) } });
  expect(extras([m("a", 90, heard(1.5)), m("b", 60, heard(0))])).toEqual(["b"]);
  expect(extras([m("a", 90, heard(2.5)), m("b", 60, heard(0))])).toEqual([]);
  expect(extras([m("a", 90, heard(62.5)), m("b", 60, heard(60))])).toEqual([]); // (also when the daemon has been dead for an hour)
  expect(extras([m("a", 90, { refused: "no" }), second])).toEqual([]);
  // Made in the same moment, the two still know which is which.
  expect(extras([m("b", 5), m("a", 5)])).toEqual(["b"]);
});
