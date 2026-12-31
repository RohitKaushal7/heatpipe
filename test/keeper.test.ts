import { afterEach, expect, test } from "bun:test";
import type { CloudAccount } from "../src/laptop/config.ts";
import { openDb } from "../src/laptop/db.ts";
import { digitalOcean } from "../src/laptop/digitalocean.ts";
import { type Keeper, makeKeeper, NotNowError, type Reached } from "../src/laptop/keeper.ts";
import { oracleCloud } from "../src/laptop/oracle.ts";
import type { MachineEntry } from "../src/laptop/rules.ts";
import type { Holds, Load, Use } from "../src/shared/protocol.ts";
import { type FakeCloud, fakeCloud } from "./cloud/fake.ts";
import { fakeOracle } from "./cloud/fake-oracle.ts";
import { movedClock, tempDir } from "./fixtures.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SIX = 6 * HOUR;
const TAG = "heatpipe-12345678";
const fakes: Pick<FakeCloud, "stop">[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});
const account = (o: Partial<CloudAccount> = {}): CloudAccount => ({
  ...{ name: "work", owners: ["acme"], folders: [], cloud: "digitalocean", region: "blr1", size: "c-16" },
  ...{ monthlyLimit: 50, idleMinutes: 10, maxRunHours: 6 },
  ...o,
});

/** Stands in for a machine's runner and the connection to it. */
class Box implements Reached {
  silentFor = 0;
  busy = false;
  building = false;
  usedAt: number;
  closed = false;
  toldOff = 0;
  askedToClose = 0;
  stopped = false;
  holds: Holds = { bases: {}, setup: {} };
  load?: Load;
  prepared = 0;
  updates = 0;
  canPrepare = true;
  readonly socket: string;
  constructor(
    readonly name: string,
    readonly clock: ReturnType<typeof movedClock>,
  ) {
    this.usedAt = clock.now();
    this.socket = `/sockets/${name}`;
  }
  get use(): Use | null {
    const idleFor = this.busy ? 0 : this.clock.now() - this.usedAt;
    const { holds, load } = this;
    return { version: "1", inUse: this.busy, idleFor, building: this.building, runs: [], holds, load };
  }
  ask = async () => (this.silentFor > 0 ? null : this.use);
  close = async () => {
    this.askedToClose++;
    if (!this.busy && !this.building) this.closed = true;
    return this.closed;
  };
  reopen = async () => {
    this.closed = false;
  };
  off = async () => {
    this.toldOff++;
    this.whenOff?.();
  };
  whenOff?: () => void;
  prepareSave = async () => {
    this.prepared++;
    if (!this.canPrepare) throw new Error("something is still mounted");
  };
  update = async () => void this.updates++;
  stop = () => {
    this.stopped = true;
  };
  work(on: boolean) {
    if (this.busy && !on) this.usedAt = this.clock.now();
    this.busy = on;
  }
}

async function start(o: Partial<CloudAccount> = {}, state?: string) {
  const clock = movedClock();
  const fake = fakeCloud({ clock });
  fakes.push(fake);
  const dir = state ?? (await tempDir());
  const db = openDb(dir);
  const boxes = new Map<string, Box>();
  const notes: string[] = [];
  const said: string[] = [];
  const waiting = new Set<string>();
  const slow = { reach: 0 };
  const off = { is: false };
  /** What each machine is told of how long it may be unused. */
  const told = new Map<string, () => { idle: number }>();
  const cloud = digitalOcean(fake.token, { api: fake.url, pause: 1 });
  const build = (): Keeper =>
    makeKeeper(account(o), {
      ...{ cloud, db, clock, tag: TAG },
      keys: async () => ["7"],
      fresh: async () => ({ hostKey: "ssh-ed25519 AAAA", userData: "" }),
      async reach(e: MachineEntry, _, about) {
        told.set(e.name, about);
        for (const until = clock.now() + slow.reach; clock.now() < until; ) await clock.sleep(1000);
        const box = boxes.get(e.name) ?? new Box(e.name, clock);
        boxes.set(e.name, box);
        return box;
      },
      isWaitedFor: (name) => waiting.has(name),
      isOff: () => off.is,
      notify: (title, text) => void notes.push(`${title}: ${text}`),
    });
  const s = {
    ...{ clock, fake, db, cloud, boxes, notes, said, waiting, slow, off, build, dir, told },
    keeper: build(),
    say: (line: string) => void said.push(line),
    need: (maxMs = SIX) => s.keeper.need({ maxMs, say: s.say }),
    /** Lets time go by with the daemon at work. */
    async pass(ms: number, step = 10_000) {
      for (let gone = 0; gone < ms; gone += step) {
        clock.pass(step);
        await s.keeper.tick();
      }
    },
    names: () => [...fake.machines.values()].map((m) => m.name),
    deletes: () => fake.calls.filter((c) => c.startsWith("DELETE")).length,
    creates: () => fake.calls.filter((c) => c === "POST /v2/droplets").length,
  };
  return s;
}

test("it can say how long a command would wait: not at all, for a start from an image, or for longer", async () => {
  const s = await start();
  expect(s.keeper.expect(SIX)).toBe("long"); // (nothing is there, not even an image)
  s.slow.reach = 40_000;
  const first = s.need();
  while (s.db.machines().length === 0) await Bun.sleep(0);
  expect(s.keeper.expect(SIX)).toBe("long"); // (on its way, from plain Ubuntu)
  const m = await first;
  expect(s.keeper.expect(SIX)).toBe("up");
  s.boxes.get(m.name)!.silentFor = 1000;
  expect(s.keeper.expect(SIX)).toBe("soon"); // (it is there, but doesn't answer at this moment)

  const t = await start();
  const image = { name: "heatpipe-image", region: "blr1", bytes: 1e9, minDisk: 25 };
  t.fake.images.set(image.name, { ...image, id: 77, readyAt: 0 });
  const saved = { ...image, account: "work", id: "77", state: "ready" as const, madeAt: 0 };
  t.db.addImage({ ...saved, holds: { bases: {}, setup: {} } });
  expect(t.keeper.expect(SIX)).toBe("soon");
  t.slow.reach = 40_000;
  const second = t.need();
  while (t.db.machines().length === 0) await Bun.sleep(0);
  expect(t.keeper.expect(SIX)).toBe("soon");
  await second;
  t.db.changeImage(image.name, { bad: true });
  expect(t.keeper.expect(SIX)).toBe("up");

  const spent = await start({ monthlyLimit: 1 });
  const up = await spent.need();
  spent.clock.pass(10 * 3_600_000);
  expect(spent.keeper.expect(SIX)).toBe("up"); // (the one there is goes on)
  spent.boxes.get(up.name)!.closed = true;
  spent.db.dropMachine(up.name, "idle", spent.clock.now());
  expect(spent.keeper.expect(SIX)).toBe("refused");
});

test("three commands at once get one machine, and each is told once what it waits for", async () => {
  const s = await start();
  s.slow.reach = 40_000;
  const got = await Promise.all([s.need(), s.need(), s.need()]);
  expect(new Set(got.map((g) => g.name)).size).toBe(1);
  expect(s.creates()).toBe(1);
  expect(s.said.length).toBe(3);
  for (const line of s.said) expect(line).toContain("starting a machine");
  expect(s.db.machines()).toMatchObject([{ state: "up", account: "work", price: 0.5 }]);
  await s.need();
  expect([s.creates(), s.said.length]).toEqual([1, 3]); // (it is there: nothing to say)
});

test("a new daemon that only has to reach the machine again doesn't speak of starting one", async () => {
  const s = await start();
  const m = await s.need();
  s.said.length = 0;
  s.keeper = s.build();
  s.slow.reach = 3000;
  expect((await s.need()).name).toBe(m.name);
  expect(s.said).toEqual([]);
});

test("10 minutes without use: it is closed, deleted, and counted", async () => {
  const s = await start();
  const m = await s.need();
  const box = s.boxes.get(m.name)!;
  box.work(true);
  await s.pass(3 * MIN);
  box.work(false);
  await s.pass(9.5 * MIN);
  expect(s.names()).toEqual([m.name]);
  await s.pass(MIN);
  expect(s.names()).toEqual([]);
  expect([box.closed, box.stopped]).toEqual([true, true]);
  expect(s.db.machines()).toEqual([]);
  expect(s.db.spent("work", s.clock.now())).toBeCloseTo((0.5 * 13.4) / 60, 2);
});

test("the account's own idle time counts", async () => {
  const s = await start({ idleMinutes: 2 });
  await s.need();
  await s.pass(1.5 * MIN);
  expect(s.names().length).toBe(1);
  await s.pass(MIN);
  expect(s.names()).toEqual([]);
});

test("heatpipe turned off: a machine that nobody uses goes at once, and one in use when it is done", async () => {
  const s = await start();
  const idle = await s.need();
  s.off.is = true;
  expect((await s.keeper.status()).machines[0]!.goesAt).toBe(s.clock.now());
  await s.keeper.tick();
  expect([s.names(), s.boxes.get(idle.name)!.askedToClose]).toEqual([[], 1]);
  for (const what of ["run", "command", "build"] as const) {
    s.off.is = false;
    const m = await s.need();
    const box = s.boxes.get(m.name)!;
    if (what === "run") box.work(true);
    if (what === "command") s.waiting.add(m.name);
    if (what === "build") box.building = true;
    s.off.is = true;
    await s.pass(HOUR, MIN);
    expect([what, s.names()]).toEqual([what, [m.name]]);
    box.work(false);
    box.building = false;
    s.waiting.clear();
    await s.keeper.tick();
    expect([what, s.names()]).toEqual([what, []]);
  }
});

test("heatpipe turned off and a machine that doesn't answer: it has as long as ever, since a run may be on it", async () => {
  for (const [wasBusy, until] of [
    [true, HOUR],
    [false, 10 * MIN],
  ] as const) {
    const s = await start();
    const m = await s.need();
    const box = s.boxes.get(m.name)!;
    box.work(wasBusy);
    await s.keeper.tick();
    s.off.is = true;
    for (let gone = MIN; gone < until - MIN; gone += MIN) {
      box.silentFor = gone;
      await s.pass(MIN);
    }
    expect([wasBusy, s.names()]).toEqual([wasBusy, [m.name]]);
  }
});

test("in use, or with a command waiting for it, or building: never deleted, over 5 hours", async () => {
  for (const what of ["run", "command", "build"] as const) {
    const s = await start();
    const m = await s.need();
    if (what === "run") s.boxes.get(m.name)!.busy = true;
    if (what === "command") s.waiting.add(m.name);
    if (what === "build") s.boxes.get(m.name)!.building = true;
    await s.pass(5 * HOUR, MIN);
    expect([what, s.names(), s.deletes()]).toEqual([what, [m.name], 0]);
    expect(s.boxes.get(m.name)!.askedToClose).toBe(0);
  }
});

test("a command that comes while the machine is being deleted gets a new one", async () => {
  const s = await start();
  const m = await s.need();
  s.clock.pass(10 * MIN);
  let late: Promise<{ name: string }> | undefined;
  s.fake.hooks.before = (call) => {
    if (call.startsWith("DELETE")) late ??= s.need();
  };
  await s.keeper.tick();
  const next = await late!;
  expect(next.name).not.toBe(m.name);
  expect(s.names()).toEqual([next.name]);
});

test("a run that began just before the close keeps the machine", async () => {
  const s = await start();
  const m = await s.need();
  const box = s.boxes.get(m.name)!;
  s.clock.pass(11 * MIN);
  const ask = box.close;
  box.close = async () => {
    box.work(true);
    return ask();
  };
  await s.keeper.tick();
  expect(s.names()).toEqual([m.name]);
  expect((await s.need()).name).toBe(m.name);
});

test("found switched off: deleted at once, and the next command gets another", async () => {
  const s = await start();
  const m = await s.need();
  [...s.fake.machines.values()][0]!.status = "off";
  s.boxes.get(m.name)!.silentFor = 3 * MIN;
  await s.pass(MIN);
  expect(s.names()).toEqual([]);
  expect((await s.need()).name).not.toBe(m.name);
});

test("someone deleted it in the cloud's own pages: it is forgotten, and the next command gets another", async () => {
  const s = await start();
  const m = await s.need();
  await s.pass(5 * MIN);
  s.fake.machines.clear();
  s.boxes.get(m.name)!.silentFor = 3 * MIN;
  await s.pass(MIN);
  expect(s.db.machines()).toEqual([]);
  expect((await s.need()).name).not.toBe(m.name);
});

test("a runner that never answers: the machine goes after 15 minutes, and the command is told", async () => {
  const s = await start();
  s.slow.reach = 10 * HOUR;
  const before = s.clock.now();
  const e = await s.need().catch((e) => e);
  expect(e.message).toContain("didn't answer");
  expect(s.clock.now() - before).toBeLessThan(17 * MIN);
  await s.pass(MIN);
  expect(s.names()).toEqual([]);
  expect(s.db.machines()).toEqual([]);
});

test("a silent runner: kept for an hour if it was in use, 10 minutes after its last use if not", async () => {
  for (const [busy, until] of [
    [true, 60],
    [false, 10],
  ] as const) {
    const s = await start();
    const m = await s.need();
    const box = s.boxes.get(m.name)!;
    box.busy = busy;
    await s.keeper.tick();
    for (let i = 0; i < (until - 1) * 6; i++) {
      box.silentFor += 10_000;
      await s.pass(10_000);
    }
    expect([busy, s.names().length]).toEqual([busy, 1]);
    for (let i = 0; i < 15; i++) {
      box.silentFor += 10_000;
      await s.pass(10_000);
    }
    expect([busy, s.names().length]).toEqual([busy, 0]);
  }
});

test("a machine that hasn't answered for 2 minutes isn't given to a new command, whatever its own does", async () => {
  const s = await start();
  const m = await s.need();
  const box = s.boxes.get(m.name)!;
  box.busy = true;
  await s.keeper.tick();
  box.silentFor = 1.9 * MIN;
  expect((await s.need()).name).toBe(m.name);
  box.silentFor = 2 * MIN;
  expect((await s.need()).name).not.toBe(m.name);
  await s.pass(10 * MIN);
  expect(s.names()).toContain(m.name);
});

test("the daemon dies right after asking for a machine, and the cloud's list is slow: it is still found and deleted", async () => {
  const s = await start();
  s.fake.next.listAfter = 10 * MIN;
  s.fake.next.loseAnswer = "POST /v2/droplets";
  s.fake.hooks.before = (call) => {
    if (call !== "POST /v2/droplets") return;
    s.fake.next.portal = "ok"; // (nothing reaches the first daemon any more)
  };
  await s.need().catch(() => {});
  const [e] = s.db.machines();
  s.db.changeMachine(e!.name, { state: "starting" }); // (as it was when it died)
  s.fake.hooks.before = undefined;
  s.fake.next.portal = undefined;
  expect(s.names().length).toBe(1);
  s.keeper = s.build();
  await s.pass(4 * MIN);
  expect(s.db.machines()).toMatchObject([{ state: "maybe" }]);
  await s.pass(8 * MIN);
  expect(s.names()).toEqual([]);
});

test("a daemon that dies while it makes a machine: the next one hands out that machine", async () => {
  const s = await start();
  s.slow.reach = 60_000;
  const first = s.need();
  first.catch(() => {});
  for (let i = 0; i < 200 && s.names().length === 0; i++) await Bun.sleep(1);
  const next = s.build();
  const m = await next.need({ maxMs: SIX, say: s.say });
  expect(s.names()).toEqual([m.name]);
  expect(s.creates()).toBe(1);
});

test("a machine in the record that was never made holds a command up for 2 minutes, not for good", async () => {
  const s = await start();
  const m = await s.need();
  s.db.addMachine({
    ...s.db.machine(m.name)!,
    name: "heatpipe-nevera",
    id: null,
    state: "starting",
    madeAt: s.clock.now(),
  });
  s.boxes.get(m.name)!.silentFor = 5 * MIN;
  s.db.changeMachine(m.name, { state: "maybe" }); // (out of the way)
  const before = s.clock.now();
  const next = await s.build().need({ maxMs: SIX, say: s.say });
  expect(next.name).not.toBe("heatpipe-nevera");
  expect(s.clock.now() - before).toBeLessThan(3 * MIN);
});

test("too old for another run: it finishes its own, and the next command gets a new one meanwhile", async () => {
  const s = await start();
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  await s.pass(16.9 * HOUR, 5 * MIN);
  expect((await s.need()).name).toBe(m.name);
  expect((await s.need(12 * HOUR)).name).not.toBe(m.name); // (one that may take 12 hours needs a younger one)
  await s.pass(0.2 * HOUR, 5 * MIN);
  const next = await s.need();
  expect(next.name).not.toBe(m.name);
  expect(s.names()).toContain(m.name);
  s.boxes.get(m.name)!.work(false);
  s.boxes.get(next.name)!.busy = true;
  await s.pass(11 * MIN);
  expect(s.names()).not.toContain(m.name);
});

test("at the month's limit no machine is made, and a machine that is up goes on", async () => {
  const s = await start({ monthlyLimit: 1 });
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  await s.pass(2.1 * HOUR, MIN);
  expect((await s.need()).name).toBe(m.name);
  s.boxes.get(m.name)!.work(false);
  await s.pass(11 * MIN);
  const e = await s.need().catch((e) => e);
  expect(e.message).toContain("$1 ");
  expect(e.message).toContain("monthly_limit");
  expect(s.names()).toEqual([]);
});

test("from 80% of the limit it is said once a day", async () => {
  const s = await start({ monthlyLimit: 1 });
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  await s.pass(1.7 * HOUR, MIN);
  s.said.length = 0;
  await s.need();
  await s.need();
  expect(s.said.filter((l) => l.includes("monthly")).length + s.said.filter((l) => l.includes("month's")).length).toBe(
    1,
  );
});

test("the cloud's refusal reaches the command in its own words, and nothing is left", async () => {
  const s = await start();
  s.fake.next.refuse = { path: "POST /v2/droplets", status: 422, message: "This size is currently restricted" };
  const e = await s.need().catch((e) => e);
  expect(e.message).toContain("currently restricted");
  expect(s.db.machines()).toEqual([]);
});

test("a delete the cloud refuses: the machine is told to go off, the person hears of it, and no other is made", async () => {
  const s = await start();
  const m = await s.need();
  s.fake.next.refuse = { path: "DELETE", status: 403, message: "You are not authorized" };
  await s.pass(12 * MIN);
  expect(s.boxes.get(m.name)!.toldOff).toBeGreaterThan(0);
  expect(s.notes.length).toBe(1);
  expect(s.notes[0]).toContain(`cloud.digitalocean.com/droplets/${s.db.machine(m.name)!.id}`);
  const e = await s.need().catch((e) => e);
  expect(e.message).toContain("not authorized");
  expect(s.creates()).toBe(1);
  s.fake.calls.length = 0;
  await s.pass(10 * MIN);
  expect(s.deletes()).toBeGreaterThan(5);
  expect(s.deletes()).toBeLessThan(12); // (it is tried again, about once a minute)
  await s.pass(51 * MIN, MIN);
  expect(s.notes.length).toBe(2); // (once an hour)
  // The next daemon knows it too.
  s.keeper = s.build();
  expect((await s.need().catch((e) => e)).message).toContain("not authorized");
  s.fake.next.refuse = undefined;
  await s.pass(2 * MIN);
  expect(s.names()).toEqual([]);
  expect((await s.need()).name).not.toBe(m.name);
});

test("someone renames it in the cloud's own pages: it isn't touched or used any more, and the person hears of it", async () => {
  const s = await start();
  const m = await s.need();
  [...s.fake.machines.values()][0]!.name = "keep-this-one";
  await s.pass(MIN);
  const e = await s.need().catch((e) => e);
  expect(e.message).toContain("name or tag was changed");
  await s.pass(HOUR, MIN);
  expect([s.names(), s.deletes(), s.boxes.get(m.name)!.toldOff]).toEqual([["keep-this-one"], 0, 0]);
  expect(s.notes.length).toBeGreaterThan(0);
});

test("the cloud can't be reached when an idle machine should go: it can be used again, and goes later", async () => {
  const s = await start();
  const m = await s.need();
  await s.pass(9.5 * MIN);
  s.clock.pass(30_000);
  s.db.changeMachine(m.name, { matchedAt: s.clock.now() });
  s.fake.next.portal = "ok"; // (between the last look at the cloud and the delete)
  await s.keeper.tick();
  expect([s.boxes.get(m.name)!.askedToClose, s.boxes.get(m.name)!.closed]).toEqual([1, false]);
  expect((await s.need()).name).toBe(m.name);
  s.fake.next.portal = undefined;
  await s.pass(2 * MIN);
  expect(s.names()).toEqual([]);
});

test("the state folder wiped with a machine up: status names it, nothing is deleted unasked, `down` by its name does", async () => {
  const s = await start();
  const m = await s.need();
  const fresh = await start();
  // A new state folder, the same cloud and laptop.
  const db = openDb(await tempDir());
  const keeper = makeKeeper(account(), {
    ...{ cloud: s.cloud, db, clock: s.clock, tag: TAG, keys: async () => ["7"] },
    fresh: async () => ({ hostKey: "", userData: "" }),
    reach: async (e) => new Box(e.name, s.clock),
    isWaitedFor: () => false,
    notify: () => {},
  });
  for (let i = 0; i < 100; i++) {
    s.clock.pass(MIN);
    await keeper.tick();
  }
  expect(s.names()).toEqual([m.name]);
  expect((await keeper.status()).strays).toEqual([m.name]);
  expect(await keeper.down({ force: true })).toMatchObject({ ok: false });
  expect(await keeper.down({ name: m.name, force: true })).toMatchObject({ ok: false, stray: true });
  expect(s.names()).toEqual([m.name]);
  expect(await keeper.down({ name: m.name, force: true, stray: true })).toMatchObject({ ok: true });
  expect(s.names()).toEqual([]);
  expect(fresh.names()).toEqual([]);
});

test("down: refuses while something runs, and does it when forced", async () => {
  const s = await start();
  const m = await s.need();
  expect(await s.keeper.down({ force: false, name: "heatpipe-nobody" })).toMatchObject({ ok: false });
  s.boxes.get(m.name)!.busy = true;
  await s.keeper.tick();
  const no = await s.keeper.down({ force: false });
  expect(no).toMatchObject({ ok: false, busy: true });
  expect(s.names()).toEqual([m.name]);
  expect(await s.keeper.down({ force: true })).toMatchObject({ ok: true });
  expect(s.names()).toEqual([]);
  expect(await s.keeper.down({ force: true })).toMatchObject({ ok: false });
});

test("while a delete takes its time the status says so, and down says it too instead of speaking of a stray", async () => {
  const s = await start();
  const m = await s.need();
  const why = async () => (await s.keeper.status()).machines.map((x) => x.why);
  const planted = [...s.fake.machines.values()][0]!;
  let during: Promise<string[]> | undefined;
  s.fake.hooks.before = (call) => {
    if (call.startsWith("DELETE")) during ??= why();
    if (call.startsWith("GET")) s.fake.machines.set(`${planted.id}`, planted); // (still shown for a while)
  };
  expect(await s.keeper.down({ name: m.name, force: false })).toMatchObject({ ok: true });
  expect(await during).toEqual(["being deleted"]);
  expect(await why()).toEqual(["being deleted"]);
  const deletes = s.deletes();
  const again = await s.keeper.down({ name: m.name, force: false });
  expect(again).toEqual({ ok: true, message: `${m.name} is being deleted` });
  expect(s.deletes()).toBe(deletes);
  // One that the cloud refused to delete is tried again when a person says so.
  s.fake.hooks.before = undefined;
  s.db.changeMachine(m.name, { refused: "not today" });
  expect(await s.keeper.down({ name: m.name, force: true })).toMatchObject({ ok: true });
  expect(s.names()).toEqual([]);
});

test("a delete that came to nothing: the machine is there as before", async () => {
  const s = await start();
  const m = await s.need();
  s.fake.next.refuse = { path: "", status: 401, message: "Unable to authenticate you", id: "Unauthorized" };
  expect(await s.keeper.down({ name: m.name, force: true })).toMatchObject({ ok: false });
  s.fake.next.refuse = undefined;
  expect((await s.keeper.status()).machines.map((x) => x.why)).toEqual(["idle"]);
});

test("down for a machine that may exist, as the cloud never answered: it says that, and deletes nothing unseen", async () => {
  const s = await start();
  s.db.addMachine({
    ...{ name: "heatpipe-maybee", account: "work", tag: TAG, id: null, address: null, hostKey: "", size: "c-16" },
    ...{ price: 0.5, region: "blr1", madeAt: s.clock.now(), state: "maybe", heard: null, savingAt: null, image: null },
    ...{ matchedAt: null, refused: null },
  } as Parameters<typeof s.db.addMachine>[0]);
  const got = await s.keeper.down({ name: "heatpipe-maybee", force: true });
  expect(got).toMatchObject({ ok: true, message: expect.stringContaining("never confirmed") });
  expect(s.deletes()).toBe(0);
});

test("leaving: a machine nobody uses gets its delete at once, one in use gets none", async () => {
  const s = await start();
  const m = await s.need();
  await s.pass(MIN);
  s.boxes.get(m.name)!.busy = true;
  await s.keeper.leaving();
  expect(s.deletes()).toBe(0);
  s.boxes.get(m.name)!.work(false);
  s.fake.calls.length = 0;
  await s.keeper.leaving();
  expect(s.fake.calls).toEqual([`DELETE /v2/droplets/${s.db.machine(m.name)!.id}`]);
});

// Saving a machine as an image.

const HOLDS: Holds = { bases: { "app-1": "aaaa" }, setup: { heatpipe: "v1" } };
/** With a machine up that holds something, and a machine that goes off when its runner says so. */
async function withSomething(o: Partial<CloudAccount> = {}) {
  const s = await start(o);
  const m = await s.need();
  const box = s.boxes.get(m.name)!;
  box.holds = HOLDS;
  const machine = [...s.fake.machines.values()][0]!;
  box.whenOff = () => {
    machine.status = "off";
    box.silentFor = MIN;
  };
  return { ...s, m, box, machine, s };
}
const savedNames = (s: { fake: FakeCloud }) => [...s.fake.images.keys()];

test("idle with something new: switched off, saved under a name that is in the record, and then deleted", async () => {
  const { s, m, box, fake, db } = await withSomething();
  fake.next.saveTakes = 80_000;
  let recorded: unknown;
  fake.hooks.before = (call) => {
    if (call.endsWith("/actions") && call.startsWith("POST"))
      recorded = {
        images: db.images().map((i) => [i.state, i.holds]),
        machine: db.machine(m.name)?.state,
        off: s.names().length,
      };
  };
  await s.pass(10.5 * MIN);
  expect(recorded).toEqual({ images: [["saving", HOLDS]], machine: "saving", off: 1 });
  expect([box.prepared, box.toldOff, box.stopped]).toEqual([1, 1, true]);
  expect(savedNames(s)).toEqual([expect.stringMatching(/^heatpipe-12345678-\d{8}-\d{6}$/)]);
  expect(s.names()).toEqual([m.name]); // (the image isn't complete yet)
  await s.pass(2 * MIN);
  expect(s.names()).toEqual([]);
  expect(db.images()).toMatchObject([{ state: "ready", bytes: 5e9, minDisk: 200, region: "blr1", holds: HOLDS }]);
  expect(db.images()[0]!.id).toBe(`${[...fake.images.values()][0]!.id}`);
});

test("the next machine starts from the image, and goes unsaved if it learned nothing", async () => {
  const { s, fake, db } = await withSomething();
  await s.pass(13 * MIN);
  const next = await s.need();
  const [machine] = [...fake.machines.values()];
  expect(machine!.image).toBe(db.images()[0]!.id!);
  s.boxes.get(next.name)!.holds = HOLDS;
  await s.pass(11 * MIN);
  expect(s.names()).toEqual([]);
  expect(savedNames(s).length).toBe(1);
  // One that holds less than the image has nothing to add either.
  const third = await s.need();
  s.boxes.get(third.name)!.holds = { bases: {}, setup: { heatpipe: "v1" } };
  await s.pass(11 * MIN);
  expect([s.names(), savedNames(s).length]).toEqual([[], 1]);
});

test("the last two images are kept, older ones go, and other people's stay", async () => {
  const s = await start();
  s.fake.images.set("golden", { id: 5, name: "golden", bytes: 1e9, minDisk: 25, region: "blr1", readyAt: 0 });
  for (const base of ["a", "b", "c", "d"]) {
    const m = await s.need();
    s.boxes.get(m.name)!.holds = { bases: { app: base }, setup: {} };
    const [machine] = [...s.fake.machines.values()];
    s.boxes.get(m.name)!.whenOff = () => Object.assign(machine!, { status: "off" });
    await s.pass(13 * MIN);
    expect(s.names()).toEqual([]);
  }
  expect(s.db.images().map((i) => i.holds.bases.app)).toEqual(["c", "d"]);
  expect(savedNames(s).length).toBe(3);
  expect(savedNames(s)).toContain("golden");
});

test("a command during a save gets a new machine from the image before", async () => {
  const { s, m, fake, db } = await withSomething();
  await s.pass(13 * MIN);
  const first = db.images()[0]!.id;
  const second = await s.need();
  s.boxes.get(second.name)!.holds = { bases: { "app-1": "bbbb" }, setup: { heatpipe: "v1" } };
  const machine = [...fake.machines.values()][0]!;
  s.boxes.get(second.name)!.whenOff = () => Object.assign(machine, { status: "off" });
  fake.next.saveTakes = 5 * MIN;
  await s.pass(11 * MIN);
  expect(db.machine(second.name)?.state).toBe("saving");
  const third = await s.need();
  expect(third.name).not.toBe(second.name);
  expect([...fake.machines.values()].find((x) => x.name === third.name)!.image).toBe(first!);
  s.boxes.get(third.name)!.busy = true;
  await s.pass(6 * MIN);
  expect(s.names()).toEqual([third.name]);
  expect(m.name).not.toBe(third.name);
});

test("a machine that can't be cleaned, or a save the cloud refuses: it goes all the same, and the old image stays", async () => {
  const a = await withSomething();
  a.box.canPrepare = false;
  await a.s.pass(12 * MIN);
  expect([a.s.names(), a.db.images()]).toEqual([[], []]);
  const b = await withSomething();
  b.fake.next.refuse = {
    path: `POST /v2/droplets/${b.machine.id}/actions`,
    status: 422,
    message: "no snapshots today",
  };
  await b.s.pass(14 * MIN);
  expect([b.s.names(), b.db.images()]).toEqual([[], []]);
});

test("one that doesn't go off by itself is switched off by the cloud", async () => {
  const { s, box, fake } = await withSomething();
  box.whenOff = undefined;
  await s.pass(14 * MIN);
  expect(fake.calls.filter((c) => c.endsWith("/actions") && c.startsWith("POST")).length).toBe(2); // (off, then the image)
  expect([s.names(), s.db.images().length]).toEqual([[], 1]);
});

test("a save that takes more than 15 minutes: the machine goes; the image is used if it still comes, and dropped after an hour if not", async () => {
  for (const [takes, images] of [
    [30 * MIN, 1],
    [300 * MIN, 0],
  ] as const) {
    const { s, fake, db } = await withSomething();
    fake.next.saveTakes = takes;
    await s.pass(24 * MIN);
    expect(s.names().length).toBe(1);
    await s.pass(4 * MIN);
    expect(s.names()).toEqual([]);
    await s.pass(75 * MIN);
    expect([takes, db.images().filter((i) => i.state === "ready").length, db.images().length]).toEqual([
      takes,
      images,
      images,
    ]);
    expect(savedNames(s).length).toBe(images);
  }
});

test("the laptop sleeps during a save: nothing is sent then, and on waking the finished image is used", async () => {
  const { s, fake, db } = await withSomething();
  fake.next.saveTakes = 3 * MIN;
  await s.pass(10.5 * MIN);
  expect(db.images()[0]!.state).toBe("saving");
  const before = s.deletes();
  await s.keeper.leaving();
  expect(s.deletes()).toBe(before);
  s.clock.pass(8 * HOUR);
  await s.pass(30_000);
  expect(s.names()).toEqual([]);
  expect(db.images()).toMatchObject([{ state: "ready" }]);
});

test("someone deleted the image in the cloud's own pages: the next machine starts from plain Ubuntu", async () => {
  const { s, fake, db } = await withSomething();
  await s.pass(13 * MIN);
  fake.images.clear();
  s.said.length = 0;
  await s.need();
  expect([...fake.machines.values()][0]!.image).toBe("ubuntu-24-04-x64");
  expect(db.images()).toEqual([]);
  expect(s.said.join()).toContain("minutes");
});

test("an image that someone renamed isn't ours any more: not used, and not deleted", async () => {
  const { s, fake, db } = await withSomething();
  await s.pass(13 * MIN);
  [...fake.images.values()][0]!.name = "keep-this";
  await s.need();
  expect([...fake.machines.values()][0]!.image).toBe("ubuntu-24-04-x64");
  expect(db.images()).toEqual([]);
  expect(fake.images.size).toBe(1);
});

test("an image in another region isn't used, and one with only heatpipe's own setup is worth having", async () => {
  const { s, box, dir, fake } = await withSomething();
  box.holds = { bases: {}, setup: { heatpipe: "v1" } };
  await s.pass(13 * MIN);
  expect(savedNames(s).length).toBe(1);
  const elsewhere = makeKeeper(account({ region: "fra1" }), {
    ...{ cloud: s.cloud, db: openDb(dir), clock: s.clock, tag: TAG, keys: async () => ["7"] },
    fresh: async () => ({ hostKey: "", userData: "" }),
    reach: async (e) => new Box(e.name, s.clock),
    isWaitedFor: () => false,
    notify: () => {},
  });
  await elsewhere.need({ maxMs: SIX, say: s.say });
  expect([...fake.machines.values()][0]).toMatchObject({ image: "ubuntu-24-04-x64", region: "fra1" });
});

test("an image that needs a larger disk than the machine has isn't used, and that is said", async () => {
  const { s, dir, fake } = await withSomething();
  await s.pass(13 * MIN);
  const db = openDb(dir);
  const small = makeKeeper(account({ size: "c-8" }), {
    ...{ cloud: s.cloud, db, clock: s.clock, tag: TAG, keys: async () => ["7"] },
    fresh: async () => ({ hostKey: "", userData: "" }),
    reach: async (e) => new Box(e.name, s.clock),
    isWaitedFor: () => false,
    notify: () => {},
  });
  s.said.length = 0;
  await small.need({ maxMs: SIX, say: s.say });
  expect([...fake.machines.values()][0]).toMatchObject({ image: "ubuntu-24-04-x64", size: "c-8" });
  expect(s.said.join()).toContain("disk");
  expect(db.images().length).toBe(1);
});

test("an idle machine whose Ubuntu had its last updates over 30 days ago gets them, once", async () => {
  const s = await start();
  const day = (n: number) => new Date(s.clock.now() - n * 24 * HOUR).toISOString().slice(0, 10);
  const m = await s.need();
  const box = s.boxes.get(m.name)!;
  box.holds = { bases: {}, setup: { updates: day(29) } };
  await s.pass(3 * MIN);
  expect(box.updates).toBe(0);
  box.holds = { bases: {}, setup: { updates: day(31) } };
  box.busy = true;
  await s.pass(MIN);
  expect(box.updates).toBe(0); // (not while something runs)
  box.work(false);
  s.waiting.add(m.name);
  await s.pass(3 * MIN);
  expect(box.updates).toBe(0); // (nor while a command waits for it)
  s.waiting.clear();
  await s.pass(3 * MIN);
  expect(box.updates).toBe(1);
});

test("rebuild: the images go and the machine is not saved, so the next one is made from nothing", async () => {
  const { s, fake, db } = await withSomething();
  await s.pass(13 * MIN);
  const m = await s.need();
  s.boxes.get(m.name)!.holds = { bases: { "app-1": "cccc" }, setup: {} };
  s.boxes.get(m.name)!.busy = true;
  expect(await s.keeper.rebuild()).toMatchObject({ ok: false, busy: true });
  expect(db.images().length).toBe(1);
  s.boxes.get(m.name)!.work(false);
  expect(await s.keeper.rebuild()).toMatchObject({ ok: true });
  expect([s.names(), db.images(), savedNames(s)]).toEqual([[], [], []]);
  await s.need();
  expect([...fake.machines.values()][0]!.image).toBe("ubuntu-24-04-x64");
});

// Killed at any moment, and started again: afterwards there is one machine or none, and it is in the record.
const steps = 26;
test("a daemon killed at any step of making or deleting leaves nothing the next one doesn't clear up", async () => {
  let reached = 0;
  for (let at = 1; at <= steps; at++) {
    const s = await start();
    let n = 0;
    const die = () => {
      if (++n === at) {
        reached = Math.max(reached, at);
        throw new Dead();
      }
      if (n > at) throw new Dead(); // (a dead process does nothing more)
    };
    const db = new Proxy(s.db, {
      get(target, key) {
        const f = Reflect.get(target, key);
        const writes = ["addMachine", "changeMachine", "dropMachine", "addImage", "changeImage", "dropImage"];
        if (!writes.includes(`${String(key)}`)) return f;
        return (...args: unknown[]) => {
          die();
          (f as (...a: unknown[]) => unknown)(...args);
          die();
        };
      },
    });
    const dying = makeKeeper(account(), {
      ...{ cloud: s.cloud, db, clock: s.clock, tag: TAG, keys: async () => ["7"] },
      fresh: async () => ({ hostKey: "", userData: "" }),
      async reach(e) {
        const box = new Box(e.name, s.clock);
        box.holds = HOLDS;
        box.whenOff = () => {
          for (const m of s.fake.machines.values()) if (m.name === e.name) m.status = "off";
        };
        return box;
      },
      isWaitedFor: () => false,
      notify: () => {},
    });
    try {
      await dying.need({ maxMs: SIX, say() {} });
      for (let i = 0; i < 90; i++) {
        s.clock.pass(10_000);
        await dying.tick();
      }
    } catch (e) {
      if (!(e instanceof Dead)) throw e;
    }
    const recorded = s.db.machines().map((m) => m.name);
    for (const name of s.names()) expect([at, recorded]).toEqual([at, expect.arrayContaining([name])]);
    const images = s.db.images().map((i) => i.name);
    for (const name of savedNames(s)) expect([at, images]).toEqual([at, expect.arrayContaining([name])]);
    s.keeper = s.build();
    await s.pass(90 * MIN, 30_000);
    expect([at, s.names(), s.db.machines()]).toEqual([at, [], []]);
    // Every image is one that can be used, and is known.
    expect([at, savedNames(s)]).toEqual([at, s.db.images().map((i) => i.name)]);
    for (const i of s.db.images()) expect(i).toMatchObject({ state: "ready", id: expect.any(String) });
  }
  expect(reached).toBeGreaterThan(18);
});
class Dead extends Error {}

// What an independent review found, each of which left a machine running, a run lost or a command waiting.

test("a command that may take 23 hours gets one machine, not one after the other", async () => {
  const s = await start();
  s.slow.reach = 40_000;
  s.fake.hooks.before = (call) => {
    if (call === "POST /v2/droplets" && s.creates() > 5)
      s.fake.next.refuse = { path: "POST /v2/droplets", status: 422, message: "enough of this test" };
  };
  await s.need(23 * HOUR).catch(() => {});
  expect(s.creates()).toBe(1);
});

test("a token that isn't accepted any more: a command goes on, the person hears of it hourly, and an idle machine is told to go off", async () => {
  const s = await start();
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  s.fake.next.refuse = { path: "", status: 401, message: "Unable to authenticate you", id: "Unauthorized" };
  await s.pass(30 * MIN);
  expect([s.notes.length, s.boxes.get(m.name)!.toldOff]).toEqual([1, 0]);
  expect((await s.need()).name).toBe(m.name);
  expect(s.said.at(-1)).toContain("heatpipe init");
  const box = s.boxes.get(m.name)!;
  box.work(false);
  box.whenOff = () => {
    box.silentFor = HOUR;
  };
  await s.pass(23.5 * HOUR, 5 * MIN);
  expect([s.names().length, s.notes.length, s.boxes.get(m.name)!.toldOff]).toEqual([1, 24, 1]);
  expect((await s.keeper.status()).needsYou).toEqual([expect.stringContaining("heatpipe init")]);
  s.fake.next.refuse = undefined;
  await s.pass(2 * MIN);
  expect([s.names(), (await s.keeper.status()).needsYou]).toEqual([[], []]);
});

test("a token that isn't accepted any more is said also when no machine is up, until there is another", async () => {
  const s = await start();
  const says = async (live: boolean) => (await s.keeper.status({ live })).needsYou;
  expect(await says(false)).toEqual([]);
  for (const status of [401, 403]) {
    s.fake.next.refuse = { path: "", status, message: "Unable to authenticate you", id: "Unauthorized" };
    for (const live of [false, true])
      expect(await says(live)).toEqual([expect.stringMatching(/no longer accepts heatpipe's token.*heatpipe init/)]);
  }
  s.fake.next.refuse = undefined;
  s.keeper.renew(account(), s.cloud);
  expect(await says(true)).toEqual([]); // (at once, though the cloud is asked once a minute)
});

test("a token for another team doesn't make heatpipe forget a machine that is up", async () => {
  const s = await start();
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  await s.pass(5 * MIN);
  const other = await start();
  const keeper = makeKeeper(account(), {
    ...{ cloud: other.cloud, db: s.db, clock: s.clock, tag: TAG, keys: async () => ["7"] },
    fresh: async () => ({ hostKey: "", userData: "" }),
    reach: async (e) => s.boxes.get(e.name)!,
    isWaitedFor: () => false,
    notify: (_, t) => void s.notes.push(t),
  });
  // (the clock below runs ahead of what takes real time, as reaching it does: see the next test for that)
  while (!keeper.reachedOne(m.name)) await Bun.sleep(0);
  for (let i = 0; i < 30; i++) {
    s.clock.pass(10_000);
    await keeper.tick();
  }
  expect([s.names(), s.db.machines().map((x) => x.name), s.notes.length]).toEqual([[m.name], [m.name], 1]);
  expect(await keeper.down({ force: true })).toMatchObject({ ok: false, message: expect.stringContaining("team") });
  expect(s.db.machines().length).toBe(1);
});

test("nor does it while a machine that has let us in is still being set up again, however long that takes", async () => {
  const s = await start();
  const m = await s.need();
  const other = await start(); // (a cloud that says there is no such machine)
  const ready = Promise.withResolvers<void>();
  const begin = (lets: boolean) =>
    makeKeeper(account(), {
      ...{ cloud: other.cloud, db: s.db, clock: s.clock, tag: TAG, keys: async () => ["7"] },
      fresh: async () => ({ hostKey: "", userData: "" }),
      async reach(e, _giveUp, _about, letIn) {
        if (lets) letIn();
        await ready.promise;
        return s.boxes.get(e.name)!;
      },
      isWaitedFor: () => false,
      notify: (_, t) => void s.notes.push(t),
    });
  const keeper = begin(true);
  for (let i = 0; i < 12; i++) {
    s.clock.pass(10_000);
    await keeper.tick();
  }
  expect(s.db.machines().map((x) => x.name)).toEqual([m.name]);
  // (an attempt to get it ready is given up after a quarter of an hour, and the next one begins)
  for (let i = 0; i < 40; i++) {
    s.clock.pass(30_000);
    await keeper.tick();
  }
  expect(s.db.machines().map((x) => x.name)).toEqual([m.name]);
  ready.resolve();
  while (!keeper.reachedOne(m.name)) await Bun.sleep(0);
  for (let i = 0; i < 12; i++) {
    s.clock.pass(10_000);
    await keeper.tick();
  }
  expect([s.db.machines().length, s.notes.length]).toEqual([1, 1]);
});

test("one that the cloud doesn't know and that lets nobody in is forgotten by a new daemon", async () => {
  const s = await start();
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  await s.pass(5 * MIN); // (one just made is given longer)
  s.fake.machines.clear();
  const keeper = makeKeeper(account(), {
    ...{ cloud: s.cloud, db: s.db, clock: s.clock, tag: TAG, keys: async () => ["7"] },
    fresh: async () => ({ hostKey: "", userData: "" }),
    reach: () => new Promise(() => {}),
    isWaitedFor: () => false,
    notify: () => {},
  });
  for (let i = 0; i < 4; i++) {
    s.clock.pass(10_000);
    await keeper.tick();
  }
  expect(s.db.machines()).toEqual([]);
});

test("down without --force asks first when the machine can't be asked and was in use", async () => {
  const s = await start();
  const m = await s.need();
  const box = s.boxes.get(m.name)!;
  box.busy = true;
  s.waiting.add(m.name);
  await s.pass(MIN);
  box.silentFor = 12_000; // (the Wi-Fi changed a moment ago)
  expect(await s.keeper.down({ force: false })).toMatchObject({ ok: false, busy: true });
  s.waiting.clear();
  expect(await s.keeper.down({ force: false })).toMatchObject({ ok: false, busy: true });
  s.keeper = s.build(); // (a new daemon, which is still connecting)
  expect(await s.keeper.down({ force: false })).toMatchObject({ ok: false, busy: true });
  expect(s.names()).toEqual([m.name]);
});

test("after the sleep signal's delete no command gets that machine", async () => {
  const s = await start();
  const m = await s.need();
  await s.pass(MIN);
  await s.keeper.leaving();
  expect(s.names()).toEqual([]);
  expect((await s.need()).name).not.toBe(m.name);
});

test("a sleep signal's delete that never got out: the machine goes on waking, and isn't used", async () => {
  const s = await start();
  const m = await s.need();
  await s.pass(MIN);
  s.fake.next.portal = "ok";
  await s.keeper.leaving();
  s.fake.next.portal = undefined;
  expect(s.names()).toEqual([m.name]);
  expect((await s.need()).name).not.toBe(m.name);
  await s.pass(MIN);
  expect(s.names()).not.toContain(m.name);
});

test("a delete whose answer was lost: no command gets that machine any more", async () => {
  const s = await start();
  const m = await s.need();
  await s.pass(9.5 * MIN);
  s.clock.pass(30_000);
  let n = 0;
  s.fake.hooks.before = (call) => {
    if (!call.startsWith("DELETE")) return;
    if (++n === 1) s.fake.next.loseAnswer = "DELETE";
    else s.fake.next.busy = 1;
  };
  await s.keeper.tick();
  expect([n, s.names()]).toEqual([4, []]);
  expect((await s.need()).name).not.toBe(m.name);
});

test("a network outage of 70 minutes with the laptop awake: the result is fetched, not deleted", async () => {
  const s = await start();
  const m = await s.need();
  const box = s.boxes.get(m.name)!;
  box.busy = true; // (a run; later its result, which the machine holds for as long as it takes)
  s.waiting.add(m.name);
  await s.pass(MIN);
  s.fake.next.portal = "ok";
  for (let i = 0; i < 70 * 6; i++) {
    box.silentFor += 10_000;
    await s.pass(10_000);
  }
  expect(s.names()).toEqual([m.name]);
  s.fake.next.portal = undefined; // the network is back; ssh needs a few seconds longer than one HTTPS request
  box.silentFor += 2000;
  await s.pass(2000, 2000);
  await s.pass(10_000);
  expect(s.names()).toEqual([m.name]);
  for (let i = 0; i < 15; i++) {
    box.silentFor += 10_000;
    await s.pass(10_000);
  }
  expect(s.names()).toEqual([]); // (asked in vain for 2 minutes with a network, and last heard over an hour ago)
});

test("a machine that is dropped from the record by the check isn't held on to", async () => {
  const s = await start();
  const m = await s.need();
  s.db.dropMachine(m.name, "check", s.clock.now());
  expect(s.keeper.isUsable(m.name)).toBe(false);
  await s.pass(1000, 1000);
  expect([s.boxes.get(m.name)!.stopped, s.keeper.reachedOne(m.name)]).toEqual([true, null]);
});

test("down by name also deletes a stray that was in the record before", async () => {
  const s = await start();
  const m = await s.need();
  s.db.dropMachine(m.name, "the cloud doesn't know it any more", s.clock.now());
  s.keeper = s.build();
  expect((await s.keeper.status()).strays).toEqual([m.name]);
  expect(await s.keeper.down({ name: m.name, force: true, stray: true })).toMatchObject({ ok: true });
  expect(s.names()).toEqual([]);
});

test("a new daemon doesn't lose sight of a run it has only just taken over", async () => {
  const s = await start();
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  await s.pass(MIN);
  s.build();
  for (let i = 0; i < 50; i++) await Bun.sleep(1);
  expect(s.db.machine(m.name)!.heard!.inUse).toBe(true);
});

test("an open page hears which smaller sizes there are, and the cloud is asked for them once a day", async () => {
  const s = await start();
  const asked = () => s.fake.calls.filter((c) => c.startsWith("GET /v2/sizes")).length;
  const look = async (live: boolean) => {
    const got = await s.keeper.status({ live });
    await Bun.sleep(20); // (they are fetched beside the answer, which doesn't wait for them)
    return got;
  };
  expect(await look(false)).toMatchObject({ size: "c-16", maxRunHours: 6 });
  expect(asked()).toBe(0);
  await look(true);
  expect((await look(true)).sizes).toEqual([
    { slug: "c-4", cpus: 4, memory: 8 * 2 ** 30, price: 0.125 },
    { slug: "c-8", cpus: 8, memory: 16 * 2 ** 30, price: 0.25 },
    { slug: "c-16", cpus: 16, memory: 32 * 2 ** 30, price: 0.5 },
  ]);
  s.clock.pass(23 * HOUR);
  await look(true);
  expect(asked()).toBe(1);
  s.clock.pass(2 * HOUR);
  s.fake.next.refuse = { path: "GET /v2/sizes", status: 403, message: "not today" };
  await look(true);
  expect((await look(true)).sizes?.length).toBe(3); // (what is known stays)
  expect(asked()).toBe(2);
  // That may have been the network, so it isn't a whole day until the next try.
  s.fake.next.refuse = undefined;
  s.clock.pass(61 * MIN);
  await look(true);
  await look(true);
  expect(asked()).toBe(3);
});

test("a second account at the same team doesn't call this one's machine a stray", async () => {
  const s = await start();
  await s.need();
  const second = makeKeeper(
    { ...account(), name: "second" },
    {
      ...{ cloud: s.cloud, db: s.db, clock: s.clock, tag: TAG, keys: async () => ["7"] },
      fresh: async () => ({ hostKey: "", userData: "" }),
      reach: async (e) => new Box(e.name, s.clock),
      isWaitedFor: () => false,
      notify: () => {},
    },
  );
  expect((await second.status()).needsYou).toEqual([]);
});

test("down while the machine is being made: it goes as soon as it turns up, and the command hears why", async () => {
  const s = await start();
  s.slow.reach = 40_000;
  s.fake.next.listAfter = 5000;
  let asked: Promise<unknown> | undefined;
  s.fake.hooks.before = (call) => {
    if (call === "POST /v2/droplets") asked ??= s.keeper.down({ force: true });
  };
  const command = s.need().then(
    () => "got one",
    (e) => e.message,
  );
  for (let i = 0; i < 300 && !asked; i++) await Bun.sleep(1);
  await asked;
  expect(await command).toContain("heatpipe down");
  await s.pass(MIN);
  expect([s.names(), s.creates()]).toEqual([[], 1]);
});

test("leaving: a machine the check deleted doesn't keep the others from going", async () => {
  const s = await start();
  await s.need();
  s.db.dropMachine(s.db.machines()[0]!.name, "check", s.clock.now());
  const m = await s.need();
  await s.pass(1000, 1000);
  s.db.changeMachine(m.name, { matchedAt: s.clock.now() });
  await s.keeper.leaving();
  expect(s.names()).not.toContain(m.name);
});

test("a new token and other settings are used from then on", async () => {
  const s = await start();
  s.fake.next.refuse = { path: "", status: 401, message: "Unable to authenticate you", id: "Unauthorized" };
  expect(await s.need().catch((e) => e.message)).toContain("heatpipe init");
  const other = fakeCloud({ clock: s.clock });
  fakes.push(other);
  s.keeper.renew({ ...account(), idleMinutes: 3 }, digitalOcean(other.token, { api: other.url, pause: 1 }));
  await s.need();
  expect(other.machines.size).toBe(1);
  await s.pass(3 * MIN);
  expect(other.machines.size).toBe(0);
});

test("a machine the cloud doesn't list yet isn't taken for gone, so no second one is made", async () => {
  const s = await start();
  s.slow.reach = 40_000;
  s.fake.next.listAfter = 5000;
  let done = false;
  const got = s.need().finally(() => {
    done = true;
  });
  const unusable: string[] = [];
  while (!done) {
    await s.keeper.tick();
    for (const e of s.db.machines()) if (!s.keeper.isUsable(e.name)) unusable.push(e.name);
    await Bun.sleep(0);
  }
  await got;
  expect([unusable, s.creates()]).toEqual([[], 1]);
});

test("a machine that is just going away, by someone else's doing, is no reason to worry anybody", async () => {
  const s = await start();
  const m = await s.need();
  await s.pass(MIN);
  s.fake.machines.clear();
  await s.pass(50_000); // (the cloud has forgotten it already, and it still answers)
  s.boxes.get(m.name)!.silentFor = 5000;
  await s.pass(10_000);
  expect(s.keeper.isUsable(m.name)).toBe(false); // (a command would wait in vain)
  expect(s.db.machines().length).toBe(1);
  s.boxes.get(m.name)!.silentFor = 40_000;
  await s.pass(10_000);
  expect([s.db.machines(), s.notes]).toEqual([[], []]);
});

test("without a token that works, a machine that was used a moment ago isn't told to go off yet", async () => {
  const s = await start();
  const m = await s.need();
  s.fake.next.refuse = { path: "", status: 403, message: "forbidden" };
  await s.pass(9 * MIN);
  expect([s.notes.length, s.boxes.get(m.name)!.toldOff]).toEqual([1, 0]);
  await s.pass(2 * MIN);
  expect(s.boxes.get(m.name)!.toldOff).toBe(1);
});

test("down --force whose answer is lost goes on until the machine is gone, though a run is on it", async () => {
  const s = await start();
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  await s.pass(MIN);
  s.fake.hooks.before = (call) => {
    if (call.startsWith("DELETE")) s.fake.next.busy = 1; // (none of them arrives)
  };
  expect(await s.keeper.down({ force: true })).toMatchObject({
    ok: true,
    message: expect.stringContaining("got no answer"),
  });
  expect(s.names()).toEqual([m.name]);
  s.fake.hooks.before = undefined;
  await s.pass(20_000);
  expect(s.names()).toEqual([]);
});

test("a delete that the cloud takes its time with: the machine is never handed out again", async () => {
  const s = await start();
  const m = await s.need();
  s.fake.next.loseAnswer = undefined;
  const planted = [...s.fake.machines.values()][0]!;
  s.fake.hooks.before = (call) => {
    if (call.startsWith("GET")) s.fake.machines.set(`${planted.id}`, planted); // (still shown for a while)
  };
  expect(await s.keeper.down({ force: true })).toMatchObject({ ok: true, message: expect.stringContaining("being") });
  s.keeper = s.build();
  s.fake.hooks.before = undefined;
  expect((await s.need()).name).not.toBe(m.name);
  await s.pass(20_000);
  expect(s.names()).not.toContain(m.name);
});

for (const reach of [0, 40_000]) // (ready before the delete is through, or long after)
  test(`a command right after down, while the first machine is still being made, gets one of its own: ${reach}`, async () => {
    const s = await start();
    s.slow.reach = reach;
    let asked: Promise<unknown> | undefined;
    s.fake.hooks.before = (call) => {
      if (/^GET .v2.droplets.\d/.test(call)) asked ??= s.keeper.down({ force: true }); // (it is made, and being brought up)
    };
    const first = s.need().catch((e) => e.message);
    for (let i = 0; i < 1000 && !asked; i++) await Bun.sleep(1);
    await asked;
    const second = await s.need();
    expect(await first).toContain("heatpipe down");
    expect([s.creates(), s.names()]).toEqual([2, [second.name]]);
  });

// What the review of the whole stage found.

test("the answer to a save is lost: it isn't asked for twice, and the image that comes of it is known", async () => {
  const { s, fake, db, machine } = await withSomething();
  fake.next.saveTakes = 80_000;
  fake.next.loseAnswer = `POST /v2/droplets/${machine.id}/actions`;
  await s.pass(20 * MIN, 30_000);
  expect(savedNames(s).length).toBe(1);
  expect(db.images().map((i) => [i.name, i.state])).toEqual([[savedNames(s)[0]!, "ready"]]);
  expect(fake.bodies.filter((b) => b.includes('"snapshot"')).length).toBe(1);
  expect(s.names()).toEqual([]);
});

test("a save that never arrived, and whose answer didn't either: the machine goes, and nothing stays in the record", async () => {
  const { s, fake, db } = await withSomething();
  fake.hooks.before = (call) => {
    if (call.endsWith("/actions") && call.startsWith("POST")) fake.next.busy = 1;
  };
  await s.pass(90 * MIN, 30_000);
  expect([s.names(), savedNames(s), db.images()]).toEqual([[], [], []]);
});

test("rebuild asks first when a machine can't be asked and was in use, also right after a daemon's restart", async () => {
  const s = await start();
  const m = await s.need();
  s.boxes.get(m.name)!.busy = true;
  await s.pass(MIN);
  s.boxes.get(m.name)!.silentFor = 5000;
  expect(await s.keeper.rebuild()).toMatchObject({ ok: false, busy: true });
  s.slow.reach = 3000;
  expect(await s.build().rebuild()).toMatchObject({ ok: false, busy: true });
  expect(s.names()).toEqual([m.name]);
});

test("rebuild whose delete is refused says so, and keeps the images", async () => {
  const { s, db, box } = await withSomething();
  await s.pass(13 * MIN);
  await s.need();
  box.work(false);
  s.fake.next.refuse = { path: "DELETE /v2/droplets", status: 403, message: "not authorized" };
  expect(await s.keeper.rebuild()).toMatchObject({ ok: false, message: expect.stringContaining("not authorized") });
  expect([s.names().length, db.images().length]).toEqual([1, 1]);
});

test("renamed in the cloud a moment before it is saved: it isn't switched off", async () => {
  const { s, box, fake, machine } = await withSomething();
  box.whenOff = undefined;
  box.usedAt += 20_000;
  await s.pass(10 * MIN + 10_000);
  machine.name = "somebody-elses-now";
  machine.tags = [];
  fake.calls.length = 0;
  await s.pass(3 * MIN);
  expect(fake.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
  expect([box.toldOff, box.prepared, machine.status]).toEqual([0, 0, "active"]);
});

test("an image whose machine never answers isn't used again: the one before is", async () => {
  const { s, fake, db } = await withSomething();
  await s.pass(13 * MIN);
  const second = await s.need();
  s.boxes.get(second.name)!.holds = { bases: { "app-1": "bbbb" }, setup: { heatpipe: "v1" } };
  const [machine] = [...fake.machines.values()];
  s.boxes.get(second.name)!.whenOff = () => Object.assign(machine!, { status: "off" });
  await s.pass(13 * MIN);
  const [older, newest] = db.images().map((i) => i.id);
  s.slow.reach = 2 * HOUR; // nothing that starts now ever answers
  const used: string[] = [];
  for (let i = 0; i < 3; i++) {
    const asked = s.need().catch(() => {});
    for (let j = 0; j < 100 && fake.machines.size === 0; j++) await Bun.sleep(1);
    used.push([...fake.machines.values()].at(-1)!.image);
    await asked;
    await s.pass(3 * MIN);
  }
  expect(used).toEqual([newest!, older!, "ubuntu-24-04-x64"]);
});

/** Deleted by the watcher or the check, a moment before the daemon looks. */
async function deletedByAnother() {
  const s = await start();
  s.fake.next.fades = 8000;
  const m = await s.need();
  await s.pass(MIN);
  const [machine] = [...s.fake.machines.values()];
  await s.cloud.remove(`${machine!.id}`);
  s.boxes.get(m.name)!.silentFor = 5000;
  return { ...s, m, machine: machine! };
}

test("a machine that the cloud is just deleting isn't taken for one that somebody changed", async () => {
  const s = await deletedByAnother();
  await s.keeper.tick();
  expect([s.notes, s.db.machine(s.m.name)?.refused]).toEqual([[], null]);
  expect((await s.need()).name).not.toBe(s.m.name); // (and nobody has to wait for it to be gone)
  await s.pass(MIN);
  expect([s.db.machine(s.m.name), s.notes]).toEqual([null, []]);
});

test("nor does down take it for that", async () => {
  const s = await deletedByAnother();
  expect(await s.keeper.down({ force: true })).toMatchObject({ ok: true, message: expect.stringContaining("deleted") });
  await s.pass(MIN);
  expect([s.db.machines(), s.notes]).toEqual([[], []]);
});

test("one that has no tags for longer than that was changed by somebody: it isn't touched, and the person hears of it", async () => {
  const s = await start();
  const m = await s.need();
  await s.pass(MIN);
  const [machine] = [...s.fake.machines.values()];
  machine!.tags = [];
  await s.pass(5 * MIN);
  expect([s.names(), s.deletes(), s.notes.length]).toEqual([[m.name], 0, 1]);
  expect(s.db.machine(m.name)?.refused).toContain("changed");
});

const lists = (f: FakeCloud) => f.calls.filter((c) => c.startsWith("GET /v2/droplets?")).length;

test("a machine remembers when it was ready and what it started from", async () => {
  const s = await start();
  s.slow.reach = 40_000;
  const asked = s.clock.now();
  const m = await s.need();
  const e = s.db.machine(m.name)!;
  expect(e).toMatchObject({ from: "plain", cpus: 16, memory: 32 * 2 ** 30 });
  expect(e.readyAt! - asked).toBeGreaterThanOrEqual(40_000);
  // The next daemon reaches it again: that isn't when it was ready.
  s.clock.pass(5 * MIN);
  s.keeper = s.build();
  await s.need();
  expect(s.db.machine(m.name)!.readyAt).toBe(e.readyAt);
  expect((await s.keeper.status()).machines[0]).toMatchObject({ cpus: 16, memory: 32 * 2 ** 30, readyAt: e.readyAt });
  // One that was up before heatpipe kept this has no such time, rather than a wrong one.
  s.db.changeMachine(m.name, { readyAt: undefined });
  s.keeper = s.build();
  await s.need();
  expect(s.db.machine(m.name)!.readyAt).toBeUndefined();
});

test("a machine from the saved image says so", async () => {
  const s = await start();
  const image = { name: "heatpipe-image", region: "blr1", bytes: 1e9, minDisk: 25 };
  s.fake.images.set(image.name, { ...image, id: 77, readyAt: 0 });
  const saved = { ...image, account: "work", id: "77", state: "ready" as const, madeAt: 0 };
  s.db.addImage({ ...saved, holds: { bases: {}, setup: {} } });
  const m = await s.need();
  expect(s.db.machine(m.name)!.from).toBe("image");
});

test("a live status asks the cloud once a minute, any other each time", async () => {
  const s = await start();
  const m = await s.need();
  s.fake.plant({ name: "heatpipe-strayy", tags: ["heatpipe", TAG] });
  const before = lists(s.fake);
  for (let i = 0; i < 59; i++) {
    const got = await s.keeper.status({ live: true });
    expect([got.machines.map((x) => x.name), got.strays]).toEqual([[m.name], ["heatpipe-strayy"]]);
    s.clock.pass(1000);
  }
  expect(lists(s.fake) - before).toBe(1);
  s.clock.pass(2000);
  await s.keeper.status({ live: true });
  expect(lists(s.fake) - before).toBe(2);
  await s.keeper.status();
  await s.keeper.status();
  expect(lists(s.fake) - before).toBe(4);
});

test("a machine that was deleted since the cloud was asked last isn't taken for a stranger's", async () => {
  const s = await start();
  const m = await s.need();
  // An open page: the cloud's list is up to a minute old, and has the machine that goes meanwhile.
  expect((await s.keeper.status({ live: true })).machines.map((x) => x.name)).toEqual([m.name]);
  expect(await s.keeper.down({ name: m.name, force: true })).toMatchObject({ ok: true });
  expect(s.names()).toEqual([]);
  for (let i = 0; i < 90; i++) {
    const got = await s.keeper.status({ live: true });
    expect([got.machines, got.strays, got.needsYou]).toEqual([[], [], []]);
    s.clock.pass(1000);
  }
});

test("nor is one that the cloud still lists for a moment after it said that it is gone", async () => {
  const s = await start();
  const m = await s.need();
  const planted = [...s.fake.machines.values()][0]!;
  expect(await s.keeper.down({ name: m.name, force: true })).toMatchObject({ ok: true });
  // Its list is behind what it says of the machine itself.
  s.fake.hooks.before = (call) => {
    if (call.startsWith("GET /v2/droplets?")) s.fake.machines.set(`${planted.id}`, planted);
    if (call.startsWith("GET /v2/droplets/")) s.fake.machines.delete(`${planted.id}`);
  };
  expect((await s.keeper.status()).needsYou).toEqual([]);
});

test("one that is there though the record has it as gone is told of, within a minute on an open page", async () => {
  const s = await start();
  const m = await s.need();
  await s.keeper.status({ live: true });
  s.db.dropMachine(m.name, "the cloud doesn't know it any more", s.clock.now());
  s.keeper = s.build();
  s.clock.pass(MIN);
  const got = await s.keeper.status({ live: true });
  expect([got.strays, got.needsYou.length]).toEqual([[m.name], 1]);
  // Nor is it kept quiet when the cloud can't say more about it.
  s.clock.pass(MIN);
  s.fake.hooks.before = (call) => {
    if (call.startsWith("GET /v2/droplets/"))
      s.fake.next.refuse = { path: "", status: 429, message: "Too many", id: "too_many_requests" }; // biome-ignore format: a line
    else s.fake.next.refuse = undefined;
  };
  expect((await s.keeper.status({ live: true })).strays).toEqual([m.name]);
});

test("a status has what the machine says of itself", async () => {
  const s = await start();
  const m = await s.need();
  const box = s.boxes.get(m.name)!;
  box.load = { cores: [0.5, 1], ram: 1, ramOf: 2, recent: [[1.5, 1]], minutes: [], minutesAgo: 0 };
  const now = async () => (await s.keeper.status({ live: true })).machines[0]!;
  expect(await now()).toMatchObject({ load: box.load, runs: [] });
  expect((await now()).silentFor).toBeUndefined();
  expect((await s.keeper.status()).idleMinutes).toBe(10);
  box.silentFor = 7000;
  expect((await now()).silentFor).toBe(7000); // (what it said last isn't how it is now)
});

/** The same at Oracle: a machine that switches itself off isn't seen as off there, and what is saved is a copy of its disk. */
async function atOracle(o: { cores?: number; disk?: number; more?: Partial<CloudAccount> } = {}) {
  const clock = movedClock();
  const fake = fakeOracle({ clock, cores: o.cores });
  fakes.push(fake);
  const db = openDb(await tempDir());
  const boxes = new Map<string, Box>();
  const said: string[] = [];
  const disk = o.disk ?? 47;
  const open = (to = disk) =>
    oracleCloud(fake.token, { api: fake.url, sleep: clock.sleep, now: clock.now, size: "e5-16-32", disk: to });
  const cloud = open();
  const mine = (to = disk) => account({ cloud: "oracle", region: "ap-test-1", size: "e5-16-32", disk: to, ...o.more });
  const keeper = makeKeeper(mine(), {
    ...{ cloud, db, clock, tag: TAG, keys: async () => ["ssh-ed25519 AAAA"] },
    fresh: async () => ({ hostKey: "ssh-ed25519 AAAA", userData: "" }),
    async reach(e: MachineEntry) {
      const box = boxes.get(e.name) ?? new Box(e.name, clock);
      boxes.set(e.name, box);
      return box;
    },
    isWaitedFor: () => false,
    notify: () => {},
  });
  return {
    ...{ clock, fake, db, boxes, said, keeper },
    /** The configuration says another disk from now on. */
    setDisk: (to: number) => keeper.renew(mine(to), open(to), true),
    need: () => keeper.need({ maxMs: SIX, say: (line) => void said.push(line) }),
    async pass(ms: number) {
      for (let gone = 0; gone < ms; gone += 10_000) {
        clock.pass(10_000);
        await keeper.tick();
      }
    },
    up: () => [...fake.machines.values()].filter((m) => m.lifecycleState !== "TERMINATED").map((m) => m.displayName),
    disks: fake.disks,
  };
}

test("at Oracle an idle machine is stopped from outside, its disk is copied, and the next one starts from that", async () => {
  const s = await atOracle();
  Object.assign(s.fake.next, { copyTakes: 10_000, goingTakes: 40_000, diskStays: 10_000 });
  const m = await s.need();
  expect(s.said[0]).toContain("setting it up");
  const box = s.boxes.get(m.name)!;
  box.holds = HOLDS;
  const before = s.clock.now();
  await s.pass(10 * MIN);
  const asked = s.clock.now();
  await s.pass(2 * MIN);
  expect([box.prepared, box.toldOff, box.stopped]).toEqual([1, 0, true]);
  expect(asked - before).toBeLessThan(10.5 * MIN); // (it isn't waited for until it is seen as off by itself)
  expect(s.up()).toEqual([]);
  const [image] = s.db.images();
  expect(image).toMatchObject({ state: "ready", bytes: 47e9, minDisk: 47, holds: HOLDS });
  expect(s.disks()).toEqual([image!.name]);

  const next = await s.need();
  s.boxes.get(next.name)!.holds = HOLDS;
  expect(s.said[1]).not.toContain("setting it up");
  await s.pass(12 * MIN);
  expect(s.up()).toEqual([]);
  expect(s.disks()).toEqual([image!.name]); // (it learned nothing, so the copy that was made at its start stays)
});

test("at Oracle one saved disk is kept, not two: it costs more than an image", async () => {
  const s = await atOracle();
  for (const base of ["a", "b", "c"]) {
    const m = await s.need();
    s.boxes.get(m.name)!.holds = { bases: { app: base }, setup: {} };
    await s.pass(13 * MIN);
    expect(s.up()).toEqual([]);
  }
  expect(s.db.images().map((i) => i.holds.bases.app)).toEqual(["c"]);
  expect(s.disks()).toEqual([s.db.images()[0]!.name]);
});

test("at Oracle, with room for one machine only: a command during the save gets the next one as soon as there is room", async () => {
  const s = await atOracle({ cores: 13 });
  Object.assign(s.fake.next, { copyTakes: 60_000, goingTakes: 40_000, full: ["VM.Standard.E4.Flex"] });
  const m = await s.need();
  s.boxes.get(m.name)!.holds = HOLDS;
  while (s.db.machine(m.name)?.state !== "saving") await s.pass(10_000);
  let isUp = false;
  const next = s.need().then((r) => {
    isUp = true;
    return r;
  });
  for (let i = 0; i < 600 && !isUp; i++) {
    await s.keeper.tick();
    await Bun.sleep(1);
  }
  expect((await next).name).not.toBe(m.name);
  expect(s.said[1]).toContain("waiting until the previous machine is deleted");
  expect(s.up()).toEqual([(await next).name]);
});

test("at Oracle, a command during a save that replaces an older disk starts from the new one", async () => {
  const s = await atOracle();
  Object.assign(s.fake.next, { copyTakes: 30_000, goingTakes: 40_000, full: ["VM.Standard.E4.Flex"] });
  const first = await s.need();
  s.boxes.get(first.name)!.holds = { bases: { app: "a" }, setup: {} };
  await s.pass(13 * MIN);
  const second = await s.need();
  s.boxes.get(second.name)!.holds = { bases: { app: "b" }, setup: {} };
  while (s.db.machine(second.name)?.state !== "saving") await s.pass(10_000);
  let got: Reached | null = null;
  const third = s.need().then((r) => {
    got = r;
  });
  for (let i = 0; i < 600 && !got; i++) {
    await s.keeper.tick();
    await Bun.sleep(1);
  }
  await third;
  expect(s.db.images().map((i) => i.holds.bases.app)).toEqual(["b"]);
  expect(s.db.machine(got!.name)!.from).toBe("image");
});

test("at Oracle, a smaller disk in the configuration: set up anew once, and saved in that size", async () => {
  const s = await atOracle({ disk: 200 });
  const first = await s.need();
  s.boxes.get(first.name)!.holds = HOLDS;
  await s.pass(13 * MIN);
  expect(s.db.images()).toMatchObject([{ minDisk: 200 }]);
  s.setDisk(50);
  const second = await s.need();
  expect(s.said.at(-1)).toContain("doesn't fit");
  s.boxes.get(second.name)!.holds = HOLDS; // (it learned nothing new, but the one that is saved can't be used)
  await s.pass(13 * MIN);
  expect(s.db.images()).toMatchObject([{ minDisk: 50 }]);
  expect(s.disks().length).toBe(1);
  await s.need();
  expect(s.said.at(-1)).toContain("about a minute");
});

test("a machine that Oracle stopped while the laptop was away is paid for until then, not until the laptop is back", async () => {
  const s = await atOracle();
  const m = await s.need();
  await s.pass(5 * MIN);
  s.clock.pass(62 * HOUR);
  Object.assign(s.fake.named(m.name)!, { lifecycleState: "STOPPED" });
  s.boxes.get(m.name)!.silentFor = 62 * HOUR;
  await s.pass(3 * MIN);
  expect(s.up()).toEqual([]);
  expect(s.db.spent("work", s.clock.now())).toBeLessThan(0.45); // (an hour and a bit, by the most it can have been)
});

test("an edit of the configuration changes nothing of what is known about a machine that can't be deleted", async () => {
  const s = await start();
  await s.need();
  s.fake.next.refuse = { path: "DELETE", status: 403, message: "no" };
  await s.pass(12 * MIN);
  await expect(s.need()).rejects.toThrow("can't be deleted");
  s.keeper.renew({ ...account(), monthlyLimit: 60 }, digitalOcean(s.fake.token, { api: s.fake.url, pause: 1 }), true);
  await expect(s.need()).rejects.toThrow("can't be deleted");
  expect(s.creates()).toBe(1);
});

test("a machine that was told to go off and is still there is told again", async () => {
  const s = await start();
  const m = await s.need();
  s.fake.next.refuse = { path: "", status: 401, message: "Unable to authenticate you", id: "Unauthorized" };
  await s.pass(16 * MIN);
  expect(s.boxes.get(m.name)!.toldOff).toBeGreaterThan(2);
  expect(s.boxes.get(m.name)!.toldOff).toBeLessThan(6);
});

test("a disk that was left behind is shown, with what it costs, and deleted when a person says so", async () => {
  const s = await atOracle();
  const first = await s.need();
  s.boxes.get(first.name)!.holds = HOLDS;
  await s.pass(13 * MIN);
  const [image] = s.db.images();
  const second = await s.need();
  // Deleted in Oracle's own pages, which keep the disk. And a saved one whose entry was lost.
  const gone = s.fake.named(second.name)!;
  gone.lifecycleState = "TERMINATED";
  s.boxes.get(second.name)!.silentFor = HOUR;
  await s.pass(3 * MIN);
  s.fake.volumes.set("lost", {
    ...s.fake.volumes.get(gone.disk)!,
    id: "lost",
    displayName: `${TAG}-20260101-000000`,
    freeformTags: { heatpipe: "saved" },
  });
  s.fake.volumes.set("theirs", {
    ...s.fake.volumes.get(gone.disk)!,
    id: "theirs",
    displayName: "heatpipe-87654321-20260101-000000",
    freeformTags: { heatpipe: "saved" },
  });
  expect((await s.keeper.status()).needsYou).toEqual(
    [`The saved disk ${TAG}-20260101-000000 isn't in the record`].map((x) => expect.stringContaining(x)),
  ); // (the other may only be on its way out)
  s.clock.pass(15 * MIN);
  const needs = (await s.keeper.status()).needsYou;
  expect(needs.length).toBe(2);
  expect(needs.join()).toContain(`heatpipe down ${second.name}`);
  expect(needs.join()).toContain("$2.82 a month");
  expect(needs.join()).not.toContain("87654321");

  expect(await s.keeper.down({ name: second.name, force: false })).toMatchObject({ ok: false, stray: true });
  expect(s.fake.volumes.has(gone.disk)).toBe(true);
  expect(await s.keeper.down({ name: second.name, force: true, stray: true })).toMatchObject({ ok: true });
  expect(s.fake.volumes.has(gone.disk)).toBe(false);
  await s.keeper.down({ name: `${TAG}-20260101-000000`, force: true, stray: true });
  expect((await s.keeper.status()).needsYou).toEqual([]);
  expect(s.disks().sort()).toEqual(["heatpipe-87654321-20260101-000000", image!.name].sort());
  expect(await s.keeper.down({ name: "heatpipe-87654321-20260101-000000", force: true, stray: true })).toMatchObject({
    ok: false,
  });
  expect(await s.keeper.down({ name: image!.name, force: true, stray: true })).toMatchObject({ ok: false });
});

/** Two machines, because the first was full. */
async function withExtra(o: Partial<CloudAccount> = {}) {
  const s = await start({ maxMachines: 2, ...o });
  const more = () => s.keeper.more({ maxMs: SIX, say: s.say });
  const first = await s.need();
  const [one, two] = [s.boxes.get(first.name)!, await more().then((r) => s.boxes.get(r.name)!)];
  return { s, more, one, two };
}
const refused = async (work: Promise<unknown>): Promise<Error> => {
  const e = await work.then(
    () => new Error("it wasn't refused"),
    (e) => e,
  );
  expect(e).toBeInstanceOf(NotNowError);
  return e;
};

test("an extra machine goes after its own idle time, unsaved, and the first one stays its ten minutes and is saved", async () => {
  const { s, one, two } = await withExtra();
  expect(new Set(s.names())).toEqual(new Set([one.name, two.name]));
  expect((await s.need()).name).toBe(one.name); // (commands go to the first)
  const { machines } = await s.keeper.status();
  expect(machines.map((m) => [m.name, m.extra])).toEqual([
    [one.name, false],
    [two.name, true],
  ]);
  expect(machines.map((m) => Math.round((m.goesAt! - s.clock.now()) / MIN))).toEqual([10, 2]);
  one.work(true);
  two.work(true);
  for (const box of [one, two]) box.holds = HOLDS;
  await s.pass(30 * MIN);
  expect(s.names().length).toBe(2);
  one.work(false);
  two.work(false);
  await s.pass(1.5 * MIN);
  expect(s.names().length).toBe(2);
  await s.pass(MIN);
  expect(s.names()).toEqual([one.name]);
  expect([two.closed, two.prepared, s.db.images().length]).toEqual([true, 0, 0]);
  await s.pass(6 * MIN);
  expect(s.names()).toEqual([one.name]);
  await s.pass(4 * MIN);
  expect(s.names()).toEqual([]);
  expect([one.prepared, s.db.images().length]).toEqual([1, 1]);
});

test("the account's own idle time for an extra one counts. What it does alone, and with an open shell, is as on any other", async () => {
  const { s, one, two } = await withExtra({ extraIdleMinutes: 5 });
  expect([one, two].map((x) => s.told.get(x.name)!().idle)).toEqual([10 * MIN, 10 * MIN]);
  two.holds = { bases: {}, setup: { updates: "2026-01-01" } };
  await s.pass(4.5 * MIN);
  expect(two.updates).toBe(0); // (Ubuntu's updates would go with it)
  expect(s.names()).toContain(two.name);
  await s.pass(MIN);
  expect(s.names()).not.toContain(two.name);
});

test("the first one goes: the extra one takes its place, with ten minutes and its saving", async () => {
  const { s, one, two } = await withExtra();
  two.work(true);
  two.holds = HOLDS;
  expect((await s.keeper.down({ name: one.name, force: true })).ok).toBe(true);
  await s.pass(20_000);
  expect(s.names()).toEqual([two.name]);
  expect((await s.need()).name).toBe(two.name);
  expect((await s.keeper.status()).machines[0]!.extra).toBe(false);
  two.work(false);
  await s.pass(9 * MIN);
  expect(s.names()).toEqual([two.name]);
  await s.pass(3 * MIN);
  expect(s.names()).toEqual([]);
  expect(two.prepared).toBe(1);
});

test("more than max_machines are never made, however many ask, and one at a time", async () => {
  const s = await start({ maxMachines: 3 });
  s.slow.reach = 40_000;
  const more = () => s.keeper.more({ maxMs: SIX, say: s.say });
  await s.need();
  const [a, b] = await Promise.all([more(), more()]);
  expect([a!.name, s.creates()]).toEqual([b!.name, 2]);
  await more();
  expect(s.creates()).toBe(3);
  expect((await refused(more())).message).toContain("max_machines");
  expect([s.creates(), s.names().length]).toEqual([3, 3]);
  const alone = await start();
  await alone.need();
  expect((await refused(alone.keeper.more({ maxMs: SIX, say: alone.say }))).message).toContain("max_machines");
  expect(alone.creates()).toBe(1);
  // While there is none at all it is the first one that is asked for: one's own machines were full.
  const none = await start();
  expect((await none.keeper.more({ maxMs: SIX, say: none.say })).name).toBe(none.names()[0]!);
});

test("a machine that may exist counts: the cloud never said whether it made it", async () => {
  const s = await start({ maxMachines: 2 });
  await s.need();
  s.fake.next.loseAnswer = "POST /v2/droplets";
  const more = () => s.keeper.more({ maxMs: SIX, say: s.say });
  const got = await more(); // (it did, and it is found by its name)
  await refused(more());
  expect([s.creates(), s.names().length]).toEqual([2, 2]);
  // One that nobody can tell of, and one that is just being saved or deleted, may cost money as well.
  for (const state of ["maybe", "saving"] as const) {
    s.db.changeMachine(got.name, { state });
    await refused(more());
  }
  expect(s.creates()).toBe(2);
});

test("no extra machine at the month's limit, nor while one can't be deleted or was changed by somebody", async () => {
  const spent = await start({ maxMachines: 2, monthlyLimit: 1 });
  const m = await spent.need();
  spent.boxes.get(m.name)!.busy = true;
  await spent.pass(2.1 * HOUR, MIN);
  expect((await refused(spent.keeper.more({ maxMs: SIX, say: spent.say }))).message).toContain("monthly_limit");
  expect(spent.creates()).toBe(1);

  const { s, more, two } = await withExtra({ maxMachines: 3 });
  s.fake.next.refuse = { path: "DELETE", status: 403, message: "You are not authorized" };
  await s.pass(3 * MIN);
  expect((await refused(more())).message).toContain("not authorized");
  expect(s.creates()).toBe(2);
  expect(two.toldOff).toBeGreaterThan(0);

  const other = await withExtra({ maxMachines: 3 });
  const theirs = [...other.s.fake.machines.values()].find((x) => x.name === other.two.name)!;
  theirs.name = "somebody-elses";
  await other.s.pass(12 * MIN);
  expect(other.s.names()).toEqual(["somebody-elses"]); // (the first went as ever, and this one isn't touched)
  expect(other.s.notes.length).toBe(1);
});

test("the cloud has no room for an extra machine: that is what one hears, and the first goes on", async () => {
  const s = await start({ maxMachines: 2 });
  const m = await s.need();
  s.fake.next.refuse = { path: "POST /v2/droplets", status: 422, message: "This size is currently restricted" };
  expect((await refused(s.keeper.more({ maxMs: SIX, say: s.say }))).message).toContain("currently restricted");
  expect(s.db.machines().map((e) => e.name)).toEqual([m.name]);
  expect((await s.need()).name).toBe(m.name);
});

test("a daemon that dies while an extra one is made, or with two up: the next one looks after both", async () => {
  const s = await start({ maxMachines: 2 });
  const first = await s.need();
  s.slow.reach = 40_000;
  void s.keeper.more({ maxMs: SIX, say: s.say }).catch(() => {});
  while (s.db.machines().length < 2) await Bun.sleep(0);
  s.keeper = s.build();
  const got = await s.keeper.more({ maxMs: SIX, say: s.say }); // (the one that is on its way)
  expect(got.name).not.toBe(first.name);
  expect(s.creates()).toBe(2);
  s.boxes.get(first.name)!.work(true);
  s.keeper = s.build();
  await s.pass(3 * MIN);
  expect(s.names()).toEqual([first.name]);
});

test("at Oracle an extra machine starts from the spare copy, takes its disk with it, and leaves the kept one", async () => {
  const s = await atOracle({ cores: 100, more: { maxMachines: 2 } });
  Object.assign(s.fake.next, { copyTakes: 10_000, goingTakes: 40_000, diskStays: 10_000 });
  const setUp = await s.need();
  s.boxes.get(setUp.name)!.holds = HOLDS;
  await s.pass(12 * MIN);
  const [image] = s.db.images();
  expect([s.up(), s.disks()]).toEqual([[], [image!.name]]);

  const first = await s.need();
  s.boxes.get(first.name)!.holds = HOLDS;
  s.boxes.get(first.name)!.work(true);
  await s.pass(MIN); // (a command waits at least so long, and the copy is there by then)
  const extra = await s.keeper.more({ maxMs: SIX, say: (line) => void s.said.push(line) });
  expect(s.said.at(-1)).not.toContain("setting it up");
  expect(s.up().toSorted()).toEqual([first.name, extra.name].toSorted());
  await s.pass(3 * MIN);
  expect(s.up()).toEqual([first.name]);
  s.boxes.get(first.name)!.work(false);
  await s.pass(12 * MIN);
  expect(s.up()).toEqual([]);
  expect(s.disks()).toEqual([image!.name]);
});

test("at Oracle, at what the account may have: an extra machine is refused at once, and nobody waits for the first to go", async () => {
  const s = await atOracle({ cores: 13, more: { maxMachines: 2 } });
  Object.assign(s.fake.next, { full: ["VM.Standard.E4.Flex"] });
  const first = await s.need();
  s.boxes.get(first.name)!.work(true);
  const before = s.clock.now();
  await refused(s.keeper.more({ maxMs: SIX, say: (line) => void s.said.push(line) }));
  expect(s.clock.now() - before).toBeLessThan(10_000);
  expect(s.up()).toEqual([first.name]);
});
