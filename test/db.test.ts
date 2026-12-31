import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import path from "node:path";
import { type ImageEntry, openDb } from "../src/laptop/db.ts";
import type { MachineEntry } from "../src/laptop/rules.ts";
import type { Load } from "../src/shared/protocol.ts";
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
      cpuMs: null,
      ram: null,
      ...{
        rule: null,
        key: null,
        because: null,
        reason: null,
        root: null,
        folder: null,
        branch: null,
        cpus: null,
        seat: null,
      },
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

test("images are remembered, and count at $0.06 per GB and month, for as long as they are there", async () => {
  const db = openDb(await tempDir());
  const madeAt = at("2027-01-05T00:00:00");
  db.addImage(image({ madeAt }));
  expect(db.spent("work", at("2027-01-20T00:00:00"))).toBe(0); // (not there yet)
  db.changeImage(image().name, { id: "9", state: "ready", bytes: 5e9 });
  expect(db.images("work")).toEqual([image({ madeAt, id: "9", state: "ready", bytes: 5e9 })]);
  expect(db.spent("work", madeAt + 60_000)).toBeLessThan(0.0001);
  expect(db.spent("work", at("2027-01-20T00:00:00"))).toBeCloseTo(0.15, 6); // (half of 30 days)
  expect(db.spent("work", at("2027-02-04T00:00:00"))).toBeCloseTo(0.03, 6); // (only this month's part)
  db.dropImage(image().name, at("2027-01-08T00:00:00"));
  expect(db.images()).toEqual([]);
  expect(db.spent("work", at("2027-01-20T00:00:00"))).toBeCloseTo(0.03, 6);
  expect(db.spent("other", at("2027-01-20T00:00:00"))).toBe(0);
  expect(db.spent("work", at("2027-02-04T00:00:00"))).toBe(0);
});

test("what heatpipe itself wrote on the laptop is known by its size and time, for 90 days", async () => {
  const dir = await tempDir();
  const db = openDb(dir);
  const [now, quarter] = [Date.parse("2027-01-15T12:00:00Z"), 90 * 24 * 3_600_000];
  const s = { size: 5, mtimeMs: 1234.5678 };
  db.wrote.add("/p/a.snap", s, now - quarter - 1);
  expect(openDb(dir).wrote.isOurs("/p/a.snap", s)).toBe(true); // (another process sees it too)
  expect(db.wrote.isOurs("/p/a.snap", { ...s, size: 6 })).toBe(false);
  expect(db.wrote.isOurs("/p/a.snap", { ...s, mtimeMs: 1234.5679 })).toBe(false);
  expect(db.wrote.isOurs("/p/b.snap", s)).toBe(false);
  db.wrote.add("/p/b.snap", s, now);
  expect([db.wrote.isOurs("/p/a.snap", s), db.wrote.isOurs("/p/b.snap", s)]).toEqual([false, true]);
});

test("a record from before gets the new columns, and its runs have none", async () => {
  const dir = await tempDir();
  const old = new Database(path.join(dir, "heatpipe.db"), { create: true });
  old.run(`create table runs (
    id text primary key, machine text not null, project text not null, command text not null,
    pid integer not null, pidStart text not null, at integer not null, endedAt integer, code integer)`);
  old.run("insert into runs values ('a', 'one', 'app', 'pnpm test', 7, '99', 1, 5, 0)");
  old.close();
  const db = openDb(dir);
  expect(db.run("a")).toMatchObject({ code: 0, cpuMs: null, ram: null });
  db.startRun({ id: "b", machine: "one", project: "app", command: "x", pid: 7, pidStart: "99", at: 6 });
  db.endRun("b", { code: 0, at: 9, cpuMs: 1234, ram: 5e9 });
  expect(openDb(dir).run("b")).toMatchObject({ endedAt: 9, cpuMs: 1234, ram: 5e9 });
});

const minutesOf = (list: Load["minutes"], minutesAgo = 0): Load => ({
  ...{ cores: [0], ram: 1, ramOf: 2, recent: [] },
  ...{ minutes: list, minutesAgo },
});

test("minutes are kept by when they were, and one that comes twice is one row", async () => {
  const db = openDb(await tempDir());
  const now = at("2027-01-15T12:00:30");
  const two = { n: 2, cores: 3.5, most: 8, ram: 5e9 };
  const three = { n: 3, cores: 1, most: 2, ram: 6e9 };
  db.addMinutes("one", minutesOf([two, three], 30_000), now);
  // Said again later, and through a connection that takes its time.
  db.addMinutes("one", minutesOf([{ ...two, cores: 99 }, three], 40_000), now + 11_234);
  db.addMinutes("two", minutesOf([two], 90_000), now);
  expect(db.past(now - HOUR).minutes).toEqual([
    { machine: "one", at: at("2027-01-15T11:58:00"), cores: 3.5, most: 8, ram: 5e9 },
    { machine: "two", at: at("2027-01-15T11:58:00"), cores: 3.5, most: 8, ram: 5e9 },
    { machine: "one", at: at("2027-01-15T11:59:00"), cores: 1, most: 2, ram: 6e9 },
  ]);
});

test("a machine that was started again counts its minutes from nought, and keeps those from before", async () => {
  const db = openDb(await tempDir());
  const now = at("2027-01-15T12:00:00");
  db.addMinutes("host:mine:box", minutesOf([{ n: 7, cores: 1, most: 1, ram: 1 }]), now);
  db.addMinutes("host:mine:box", minutesOf([{ n: 7, cores: 2, most: 2, ram: 2 }]), now + HOUR);
  expect(db.past(now - HOUR).minutes.map((m) => m.cores)).toEqual([1, 2]);
});

test("what a saved image cost is known after it is gone", async () => {
  const root = await tempDir();
  const db = openDb(root);
  const since = at("2027-01-15T00:00:00");
  const add = (name: string, state: "ready" | "saving", madeAt: number, goneAt: number | null) => {
    db.addImage(image({ name, state, madeAt, bytes: 5e9 }));
    if (goneAt !== null) db.dropImage(name, goneAt);
  };
  add("heatpipe-long-ago", "ready", since - 9 * HOUR, since - HOUR);
  add("heatpipe-before", "ready", since - 5 * HOUR, since + HOUR);
  add("heatpipe-never-was", "saving", since + HOUR, since + 2 * HOUR);
  add("heatpipe-now", "ready", since + HOUR, null);
  add("heatpipe-coming", "saving", since + 3 * HOUR, null);
  expect(openDb(root).past(since).images).toEqual([
    { account: "work", madeAt: since - 5 * HOUR, goneAt: since + HOUR, bytes: 5e9 },
    { account: "work", madeAt: since + HOUR, goneAt: null, bytes: 5e9 },
  ]);
  expect(db.images().map((i) => i.name)).toEqual(["heatpipe-coming", "heatpipe-now"]);
});

test("past has what touches the time asked for", async () => {
  const db = openDb(await tempDir());
  const since = at("2027-01-15T00:00:00");
  const add = (name: string, id: string | null, madeAt: number, goneAt: number | null) => {
    db.addMachine(machine({ name, id, madeAt }));
    if (goneAt !== null) db.dropMachine(name, "idle", goneAt);
  };
  add("heatpipe-before", "1", since - 5 * HOUR, since - HOUR);
  add("heatpipe-across", "2", since - 4 * HOUR, since + HOUR);
  add("heatpipe-stillup", "3", since - 3 * HOUR, null);
  add("heatpipe-nevergot", null, since + HOUR, since + 2 * HOUR);
  db.changeMachine("heatpipe-stillup", { readyAt: since - 2 * HOUR, from: "image", cpus: 16, memory: 32 * 2 ** 30 });
  const run = (id: string, start: number, end: number | null) => {
    db.startRun({ id, machine: "one", project: "app", command: "x", pid: 7, pidStart: "99", at: start });
    if (end !== null) db.endRun(id, { code: 0, at: end });
  };
  run("before", since - 2 * HOUR, since - HOUR);
  run("across", since - HOUR, since + 1);
  run("going", since - HOUR, null);
  run("after", since + HOUR, since + 2 * HOUR);
  const past = db.past(since);
  expect(past.machines).toEqual([
    {
      ...{ name: "heatpipe-across", account: "work", size: "c-16", price: 0.5, madeAt: since - 4 * HOUR },
      ...{ readyAt: null, goneAt: since + HOUR, why: "idle", from: null, cpus: null, memory: null },
    },
    {
      ...{ name: "heatpipe-stillup", account: "work", size: "c-16", price: 0.5, madeAt: since - 3 * HOUR },
      ...{ readyAt: since - 2 * HOUR, goneAt: null, why: null, from: "image", cpus: 16, memory: 32 * 2 ** 30 },
    },
  ]);
  expect(past.runs.map((r) => r.id)).toEqual(["across", "going", "after"]);
  expect(openDb(await tempDir()).past(0)).toEqual({ machines: [], runs: [], minutes: [], routing: [], images: [] });
  // Whether routing is on now may have been said long before that time.
  db.routingIs(false, since - 90 * HOUR);
  expect(db.past(since).routing).toEqual([{ at: since - 90 * HOUR, isOn: false }]);
});

test("how long a command will take: as the same one last time, or as most of its kind", async () => {
  const db = openDb(await tempDir());
  const start = Date.parse("2027-01-15T12:00:00Z");
  let n = 0;
  const ran = (key: string, seconds: number, o: { code?: number | null; project?: string; rule?: string } = {}) => {
    const at = start + n++ * MIN;
    const { project = "app-1", rule = "pnpm test", code = 0 } = o;
    const row = { project, command: key, rule, key, because: "short", reason: "x", at };
    if (code === null) return; // (still going: only a machine's runs are noted before they end)
    db.ranHere({ ...row, endedAt: at + seconds * 1000, code });
  };
  const guess = (key: string, rule = "pnpm test") => db.guess("app-1", { key, rule });
  expect(guess("a")).toBeNull();
  ran("a", 5);
  ran("a", 7, { code: 1 });
  expect(guess("a")).toEqual({ ms: 7000, of: "same" });
  for (const code of [125, 130, 137, 143]) ran("a", 1, { code }); // (stopped before it was done)
  ran("a", 900, { project: "other-2" });
  expect(guess("a")).toEqual({ ms: 7000, of: "same" });
  expect(guess("b")).toBeNull(); // (two say nothing about their kind)
  for (const s of [10, 20, 30, 40, 50, 60]) ran(`c${s}`, s);
  expect(guess("b")).toEqual({ ms: 50_000, of: "kind" }); // (5 7 10 20 30 40 50 60)
  expect(guess("b", "tsc")).toBeNull();
  for (let i = 0; i < 20; i++) ran(`d${i}`, 3);
  expect(guess("b")).toEqual({ ms: 3000, of: "kind" }); // (only the last 20 count)
});

test("how long a command takes for sure: the longest of its last three that went well, on the laptop if it ran there", async () => {
  const db = openDb(await tempDir());
  let at = 1_000_000;
  const row = { project: "app-1", command: "x", rule: "tsc", because: "short", reason: "r" };
  const here = (key: string, seconds: number, code = 0) => {
    at += 1000;
    db.ranHere({ ...row, key, at, endedAt: at + seconds * 1000, code });
  };
  const there = (key: string, seconds: number, code = 0) => {
    at += 1000;
    const run = { id: `r${at}`, machine: "heatpipe-abcdef", project: "app-1", command: "x", pid: 1, pidStart: "1", at };
    db.startRun({ ...run, rule: "tsc", key, because: "ready", reason: "r" });
    db.endRun(run.id, { code, at: at + seconds * 1000 });
  };
  const steady = (key: string) => db.steady("app-1", key);
  expect(steady("a")).toBeNull();
  here("a", 1, 1);
  expect(steady("a")).toBeNull(); // (it failed, perhaps before it had done anything)
  there("a", 7);
  expect(steady("a")).toBe(7000);
  here("a", 3);
  expect(steady("a")).toBe(3000); // (a machine takes longer for small ones, so this is what counts)
  for (const s of [9, 4, 2, 3]) here("a", s);
  here("a", 0.5, 2);
  expect(steady("a")).toBe(4000);
  // What it took last time is the laptop's word too, where there is one: that is what it would take here.
  const guess = (key: string, rule = "tsc") => db.guess("app-1", { key, rule });
  there("a", 30);
  expect(guess("a")).toEqual({ ms: 500, of: "same" });
  there("only-there", 30);
  expect(guess("only-there")).toEqual({ ms: 30_000, of: "same" });
  for (let i = 0; i < 4; i++) there(`t${i}`, 60);
  expect(guess("new")).toEqual({ ms: 4000, of: "kind" }); // (0.5 1 2 3 3 4 9)
  for (let i = 0; i < 10; i++) here(`b${i}`, 1);
  expect(steady("c")).toBeNull(); // (others of its kind say nothing: one file's test isn't all of them)
});

test("a machine's runs count for that as well, and older records have none of it", async () => {
  const dir = await tempDir();
  const db = openDb(dir);
  const run = { id: "a1", machine: "heatpipe-abcdef", project: "app-1", command: "x", pid: 1, pidStart: "1", at: 1000 };
  db.startRun({ ...run, rule: "tsc", key: "k", because: "ready", reason: "a machine was ready" });
  expect(db.guess("app-1", { key: "k", rule: "tsc" })).toBeNull();
  db.endRun("a1", { code: 0, at: 5000 });
  expect(db.guess("app-1", { key: "k", rule: "tsc" })).toEqual({ ms: 4000, of: "same" });
  db.startRun({ ...run, id: "a2" });
  expect(db.run("a2")).toMatchObject({ rule: null, key: null, because: null, reason: null, cpus: null });
  db.startRun({ ...run, id: "a3", cpus: 4 });
  expect(db.run("a3")!.cpus).toBe(4);
});

test("the record has the folder and the branch a run was started in, there and on the laptop", async () => {
  const db = openDb(await tempDir());
  const run = { id: "a1", machine: "heatpipe-abcdef", project: "app-1", command: "x", pid: 1, pidStart: "1", at: 1000 };
  const where = { root: "/w/app", folder: "apps/cli", branch: "main" };
  db.startRun({ ...run, ...where });
  expect(db.run("a1")).toMatchObject(where);
  db.startRun({ ...run, id: "a2" }); // (an older heatpipe doesn't say)
  expect(db.run("a2")).toMatchObject({ root: null, folder: null, branch: null });
  const row = { project: "app-1", command: "x", rule: "x", key: "k", because: "short", reason: "r" };
  db.ranHere({ ...row, ...where, at: 2000, endedAt: 3000, code: 0 });
  expect(db.lastRuns(1)[0]).toMatchObject({ machine: "here", ...where });
});

test("what ran on the laptop is among the last runs, and never among those that are going", async () => {
  const db = openDb(await tempDir());
  const row = { project: "app-1", command: "pnpm test", rule: "pnpm test", key: "k", because: "short", reason: "r" };
  db.ranHere({ ...row, at: 1000, endedAt: 2000, code: 3 });
  expect(db.openRuns()).toEqual([]);
  expect(db.lastRuns(5)).toMatchObject([{ ...row, machine: "here", at: 1000, endedAt: 2000, code: 3 }]);
});

test("when routing was switched off and on is noted", async () => {
  const db = openDb(await tempDir());
  db.routingIs(false, 1000);
  db.routingIs(true, 2000);
  expect(db.routing()).toEqual([
    { at: 1000, isOn: false },
    { at: 2000, isOn: true },
  ]);
});

test("a record from before keeps its runs", async () => {
  const dir = await tempDir();
  const old = new Database(path.join(dir, "heatpipe.db"), { create: true });
  old.run(`create table runs (id text primary key, machine text not null, project text not null, command text not null,
    pid integer not null, pidStart text not null, at integer not null, endedAt integer, code integer)`);
  old.run("insert into runs values ('a', 'm', 'p', 'c', 1, '1', 5, 6, 0)");
  old.close();
  expect(openDb(dir).lastRuns(3)).toMatchObject([{ id: "a", rule: null, code: 0 }]);
});

test("the folders a project was run in, the last one first, and each folder for one project only", async () => {
  const db = openDb(await tempDir());
  const origin = "github.com/acme/shop";
  expect(db.projectPlaces()).toEqual(new Map());
  db.ranIn("shop-0123abcd", { root: "/a/shop", origin }, 1);
  db.ranIn("notes-4567cdef", { root: "/a/notes", origin: null }, 2);
  db.ranIn("shop-0123abcd", { root: "/worktree/shop", origin }, 3);
  const roots = (key: string) =>
    db
      .projectPlaces()
      .get(key)
      ?.map((p) => p.root);
  expect(db.projectPlaces().get("notes-4567cdef")).toEqual([{ root: "/a/notes", origin: null }]);
  expect(roots("shop-0123abcd")).toEqual(["/worktree/shop", "/a/shop"]);
  db.ranIn("shop-0123abcd", { root: "/a/shop", origin }, 4);
  expect(roots("shop-0123abcd")).toEqual(["/a/shop", "/worktree/shop"]);
  // Its remote was added later, so it goes by another key now.
  db.ranIn("notes-89abcdef", { root: "/a/notes", origin: "github.com/acme/notes" }, 5);
  expect([roots("notes-4567cdef"), roots("notes-89abcdef")]).toEqual([undefined, ["/a/notes"]]);
  // Worktrees come and go: the oldest are forgotten.
  for (let i = 0; i < 30; i++) db.ranIn("shop-0123abcd", { root: `/w/${i}`, origin }, 10 + i);
  expect(roots("shop-0123abcd")).toEqual(Array.from({ length: 10 }, (_, i) => `/w/${29 - i}`));
});

test("what a command needs: by its own last runs on a machine, or what is usual for its kind", async () => {
  const db = openDb(await tempDir());
  const GB = 1e9;
  let at = 1_000_000;
  type Ran = { cores: number; gb: number | null; code?: number; rule?: string | null; project?: string };
  const there = (key: string, seconds: number, { cores, gb, code = 0, rule = "tsc", project = "app-1" }: Ran) => {
    at += 1000;
    const run = { id: `r${at}`, machine: "heatpipe-abcdef", project, command: "x", pid: 1, pidStart: "1", at };
    db.startRun({ ...run, rule, key, because: null, reason: null });
    const ram = gb === null ? undefined : gb * GB;
    db.endRun(run.id, { code, at: at + seconds * 1000, cpuMs: cores * seconds * 1000, ram });
  };
  const here = (key: string, seconds: number, rule = "tsc") => {
    at += 1000;
    const row = { project: "app-1", command: "x", rule, key, because: "short", reason: "r", at };
    db.ranHere({ ...row, endedAt: at + seconds * 1000, code: 0 });
  };
  const needs = (key: string, rule: string | null = "tsc") => db.needs("app-1", { key, rule });
  const nothing = { cores: null, ram: null, ms: null, longest: null, isKnown: false, seat: null };
  expect(needs("a")).toEqual(nothing);
  expect(needs("a", null)).toEqual(nothing);

  here("a", 40);
  expect(needs("a")).toEqual({ ...nothing, ms: 40_000 }); // (the laptop knows how long, but not what it takes there)
  there("a", 100, { cores: 9, gb: 9 });
  expect(needs("a")).toEqual({ ...nothing, cores: 9, ram: 9 * GB, ms: 100_000, isKnown: true });
  there("a", 60, { cores: 2, gb: 4 });
  there("a", 70, { cores: 6, gb: 3, code: 1 }); // (it did its work: a test failed)
  there("a", 65, { cores: 4, gb: 5 });
  // Memory by the last three. Cores by the last ten: on a crowded machine it got fewer than it could have used.
  const now = { cores: 9, ram: 5 * GB, ms: 70_000, longest: 70_000, isKnown: true, seat: null };
  expect(needs("a")).toEqual(now);
  expect(needs("a", null)).toEqual(now); // (one that was sent by hand)
  for (const code of [125, 130, 143]) there("a", 1, { cores: 0.1, gb: 0.1, code }); // (stopped before it was done)
  there("a", 900, { cores: 16, gb: 30, project: "other-2" });
  expect(needs("a")).toEqual(now);
  there("a", 20, { cores: 3, gb: 8, code: 137 }); // (killed, as for lack of memory: at least as much, for nobody knows how long)
  expect(needs("a")).toEqual({ ...now, ram: 8 * GB });

  // Three that shared a machine took three times as long, and had a third of the cores. That isn't what it needs.
  for (const s of [111, 112, 113]) there("b", s, { cores: 13.6, gb: 13 });
  for (const s of [290, 291]) there("b", s, { cores: 5, gb: 11 });
  expect(needs("b")).toMatchObject({ cores: 13.6, ms: 113_000, longest: 291_000 });
  for (let i = 0; i < 8; i++) there("b", 50, { cores: 2, gb: 11 });
  expect(needs("b").cores).toBe(5); // (it has changed: ten runs later nobody remembers)

  there("tiny", 0.5, { cores: 1, gb: null }); // (over before anybody looked)
  expect(needs("tiny")).toEqual({ ...nothing, cores: 1, ram: 0, ms: 500, isKnown: true });

  // Its kind says something once there are five of it.
  for (const n of [1, 2, 3, 4]) there(`v${n}`, n * 10, { cores: n, gb: n, rule: "vitest" });
  expect(needs("new", "vitest")).toEqual(nothing);
  there("v5", 50, { cores: 5, gb: 5, rule: "vitest" });
  const kind = { ...nothing, cores: 4, ram: 4 * GB, ms: 40_000 };
  expect(needs("new", "vitest")).toEqual(kind);
  here("new", 7, "vitest");
  expect(needs("new", "vitest")).toEqual({ ...kind, ms: 7000 }); // (this very command, though on the laptop)
  expect(needs("new", null)).toEqual({ ...nothing, ms: 7000 });
});

test("a run of before that says nothing of what it used says nothing of what it needs", async () => {
  const db = openDb(await tempDir());
  const run = { id: "a1", machine: "heatpipe-abcdef", project: "app-1", command: "x", pid: 1, pidStart: "1", at: 1000 };
  db.startRun({ ...run, rule: "tsc", key: "k" });
  db.endRun("a1", { code: 0, at: 5000 });
  expect(db.needs("app-1", { key: "k", rule: "tsc" })).toEqual({
    ...{ cores: null, ram: null, ms: 4000, longest: null, isKnown: false, seat: null },
  });
});

test("what a command needs is told for the CPUs it had: one that takes all there are takes more on a larger machine", async () => {
  const db = openDb(await tempDir());
  const GB = 1e9;
  let at = 1_000_000;
  const ran = (
    key: string,
    seat: number | undefined,
    cores: number,
    gb: number,
    more: { cpus?: number; machine?: string } = {},
  ) => {
    at += 1000;
    const { machine = "host:desk:desk", cpus } = more;
    const run = { id: `r${at}`, machine, project: "p", command: "x", pid: 1, pidStart: "1", at };
    db.startRun({ ...run, key, rule: key[0]!, seat, cpus });
    db.endRun(run.id, { code: 0, at: at + 100_000, cpuMs: cores * 100_000, ram: gb * GB });
  };
  const needs = (key: string) => db.needs("p", { key, rule: key[0]! });
  for (let i = 0; i < 3; i++) ran("a", 4, 3.5, 3.2);
  expect(needs("a")).toMatchObject({ cores: 3.5, ram: 3.2 * GB, seat: 4 });
  // Then on a larger one: all of them count, as they would have been there. This one had to share, and had 8 of the 16.
  ran("a", 16, 8, 13);
  expect(needs("a")).toMatchObject({ cores: 14, ram: 13 * GB, seat: 16 });
  // One that has a core, or two of many, has the same anywhere.
  for (const seat of [4, 16]) ran("b", seat, 1.5, 6);
  expect(needs("b")).toMatchObject({ cores: 1.5, ram: 6 * GB, seat: null });
  // With --cpus it is those, wherever it ran.
  ran("c", 16, 3.6, 3.3, { cpus: 4 });
  expect(needs("c").seat).toBe(4);
  // One of before that nobody noted it of: a machine that heatpipe made is in the record with its size.
  db.addMachine(machine({ name: "heatpipe-abcdef", cpus: 16 }));
  ran("d", undefined, 13.6, 13.5, { machine: "heatpipe-abcdef" });
  expect(needs("d").seat).toBe(16);
  ran("e", undefined, 13.6, 13.5);
  expect(needs("e").seat).toBeNull();
});

test("a run that is told again after a lost connection began when it began", async () => {
  const db = openDb(await tempDir());
  const run = { id: "a", machine: "m", project: "p", command: "x", pid: 1, pidStart: "1", key: "k", rule: null };
  db.startRun({ ...run, at: 1000 });
  db.startRun({ ...run, pid: 2, at: 596_000 });
  expect(db.run("a")).toMatchObject({ at: 1000, pid: 2, endedAt: null });
  db.endRun("a", { code: 0, at: 601_000, cpuMs: 1_200_000, ram: 1e9 });
  expect(db.needs("p", { key: "k", rule: null })).toMatchObject({ cores: 2, ms: 600_000 });
});
