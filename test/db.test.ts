import { expect, test } from "bun:test";
import path from "node:path";
import { type ImageEntry, openDb } from "../src/laptop/db.ts";
import type { MachineEntry } from "../src/laptop/rules.ts";
import { tempDir } from "./fixtures.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (local: string) => new Date(local).getTime(); // (no zone: the laptop's own)
const machine = (e: Partial<MachineEntry> = {}): MachineEntry => ({
  name: "heatpipe-abcdef",
  account: "work",
  tag: "heatpipe-12345678",
  id: null,
  address: null,
  hostKey: "ssh-ed25519 AAAA",
  size: "c-16",
  price: 0.5,
  region: "blr1",
  madeAt: at("2027-01-15T12:00:00"),
  state: "starting",
  heard: null,
  savingAt: null,
  image: null,
  matchedAt: null,
  refused: null,
  ...e,
});
const image = (e: Partial<ImageEntry> = {}): ImageEntry => ({
  name: "heatpipe-12345678-20270115-120000",
  account: "work",
  id: null,
  state: "saving",
  madeAt: at("2027-01-15T12:00:00"),
  bytes: 0,
  minDisk: 200,
  region: "blr1",
  holds: { bases: {}, setup: {} },
  ...e,
});
const writer = (dir: string, field: string, times: number) =>
  Bun.spawn(["bun", path.join(import.meta.dir, "db-writer.ts"), dir, field, `${times}`], {
    stdout: "pipe",
    stderr: "inherit",
  });

test("machines are remembered, changed a field at a time, and dropped", async () => {
  const dir = await tempDir();
  const db = openDb(dir);
  db.addMachine(machine());
  db.addMachine(machine({ name: "heatpipe-ghijkl", account: "other" }));
  db.changeMachine("heatpipe-abcdef", { id: "42", state: "up", heard: { at: 1, inUse: true, usedAt: 1 } });
  expect(openDb(dir).machine("heatpipe-abcdef")).toEqual(
    machine({ id: "42", state: "up", heard: { at: 1, inUse: true, usedAt: 1 } }),
  );
  expect(db.machines("work").map((m) => m.name)).toEqual(["heatpipe-abcdef"]);
  expect(db.machines().length).toBe(2);
  db.dropMachine("heatpipe-abcdef", "idle");
  expect(db.machine("heatpipe-abcdef")).toBeNull();
  expect(db.machines("work")).toEqual([]);
});

test("a name is only ever used once, and changing one that isn't there is an error", async () => {
  const db = openDb(await tempDir());
  db.addMachine(machine());
  expect(() => db.addMachine(machine())).toThrow();
  expect(() => db.changeMachine("heatpipe-zzzzzz", { id: "1" })).toThrow("heatpipe-zzzzzz");
  db.dropMachine("heatpipe-abcdef", "idle");
  expect(() => db.addMachine(machine())).toThrow(); // (its cost is still counted under that name)
});

test("only this user can read it", async () => {
  const dir = path.join(await tempDir(), "state");
  openDb(dir);
  const { statSync } = await import("node:fs");
  expect(statSync(dir).mode & 0o777).toBe(0o700);
});

test("a killed writer leaves whole entries, and what it wrote is there for others", async () => {
  const dir = await tempDir();
  const db = openDb(dir);
  db.addMachine(machine({ size: "size-0", region: "size-0" }));
  for (let round = 0; round < 3; round++) {
    const w = writer(dir, "size", 1_000_000);
    await w.stdout.getReader().read();
    await Bun.sleep(60 + round * 37);
    w.kill("SIGKILL");
    await w.exited;
    const e = openDb(dir).machine("heatpipe-abcdef")!;
    expect(e.size).not.toBe("size-0");
    expect(e.region).toBe(e.size);
  }
});

test("two processes changing different fields of one entry lose nothing", async () => {
  const dir = await tempDir();
  const db = openDb(dir);
  db.addMachine(machine());
  const both = [writer(dir, "size", 200), writer(dir, "address", 200)];
  expect(await Promise.all(both.map((w) => w.exited))).toEqual([0, 0]);
  expect(db.machine("heatpipe-abcdef")).toMatchObject({ size: "size-200", address: "address-200" });
});

test("runs: which are open, on which machine, and the last ones", async () => {
  const db = openDb(await tempDir());
  const run = (id: string, m: string, when: number) =>
    db.startRun({ id, machine: m, project: "app", command: "pnpm test", pid: 7, pidStart: "99", at: when });
  run("a", "one", 1);
  run("b", "one", 2);
  run("c", "two", 3);
  db.endRun("a", { code: 0, at: 5 });
  expect(db.openRuns().map((r) => r.id)).toEqual(["b", "c"]);
  expect(db.openRuns("one")).toEqual([
    {
      id: "b",
      machine: "one",
      project: "app",
      command: "pnpm test",
      pid: 7,
      pidStart: "99",
      at: 2,
      endedAt: null,
      code: null,
    },
  ]);
  expect(db.lastRuns(2).map((r) => r.id)).toEqual(["c", "b"]);
  expect(db.lastRuns(9).at(-1)).toMatchObject({ id: "a", code: 0, endedAt: 5 });
});

test("a month's cost: by the second, at least a minute, and machines that are gone still count", async () => {
  const db = openDb(await tempDir());
  const start = at("2027-01-15T12:00:00");
  db.addMachine(machine({ id: "1", madeAt: start }));
  expect(db.spent("work", start + 30 * MIN)).toBeCloseTo(0.25, 6);
  expect(db.spent("work", start + 1000)).toBeCloseTo(0.5 / 60, 6);
  expect(db.spent("other", start + 30 * MIN)).toBe(0);
  db.dropMachine("heatpipe-abcdef", "idle", start + HOUR);
  expect(db.spent("work", start + 5 * HOUR)).toBeCloseTo(0.5, 6);
});

test("a machine the cloud never gave an id for cost nothing", async () => {
  const db = openDb(await tempDir());
  const start = at("2027-01-15T12:00:00");
  db.addMachine(machine({ madeAt: start }));
  db.dropMachine("heatpipe-abcdef", "refused", start + HOUR);
  expect(db.spent("work", start + 5 * HOUR)).toBe(0);
});

test("only this month's part of a machine that spans two is counted", async () => {
  const db = openDb(await tempDir());
  db.addMachine(machine({ id: "1", madeAt: at("2027-01-31T22:00:00") }));
  db.dropMachine("heatpipe-abcdef", "idle", at("2027-02-01T03:00:00"));
  expect(db.spent("work", at("2027-01-31T23:59:59"))).toBeCloseTo(1, 2);
  expect(db.spent("work", at("2027-02-10T00:00:00"))).toBeCloseTo(1.5, 6);
  expect(db.spent("work", at("2027-03-01T00:00:00"))).toBe(0);
});

test("images are remembered, and count at $0.06 per GB and month", async () => {
  const db = openDb(await tempDir());
  db.addImage(image());
  expect(db.spent("work", at("2027-01-20T00:00:00"))).toBe(0); // (not there yet)
  db.changeImage(image().name, { id: "9", state: "ready", bytes: 5e9 });
  expect(db.images("work")).toEqual([image({ id: "9", state: "ready", bytes: 5e9 })]);
  expect(db.spent("work", at("2027-01-20T00:00:00"))).toBeCloseTo(0.3, 6);
  db.dropImage(image().name);
  expect(db.images()).toEqual([]);
});

test("what heatpipe itself wrote on the laptop is known by its size and time, for a week", async () => {
  const dir = await tempDir();
  const db = openDb(dir);
  const [now, week] = [Date.parse("2027-01-15T12:00:00Z"), 7 * 24 * 3_600_000];
  const s = { size: 5, mtimeMs: 1234.5678 };
  db.wrote.add("/p/a.snap", s, now - week - 1);
  expect(openDb(dir).wrote.isOurs("/p/a.snap", s)).toBe(true); // (another process sees it too)
  expect(db.wrote.isOurs("/p/a.snap", { ...s, size: 6 })).toBe(false);
  expect(db.wrote.isOurs("/p/a.snap", { ...s, mtimeMs: 1234.5679 })).toBe(false);
  expect(db.wrote.isOurs("/p/b.snap", s)).toBe(false);
  db.wrote.add("/p/b.snap", s, now);
  expect([db.wrote.isOurs("/p/a.snap", s), db.wrote.isOurs("/p/b.snap", s)]).toEqual([false, true]);
});
