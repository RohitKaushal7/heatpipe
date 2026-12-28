import { afterEach, expect, test } from "bun:test";
import type { CloudAccount } from "../src/laptop/config.ts";
import { openDb } from "../src/laptop/db.ts";
import { digitalOcean } from "../src/laptop/digitalocean.ts";
import { type Keeper, makeKeeper, type Reached } from "../src/laptop/keeper.ts";
import type { MachineEntry } from "../src/laptop/rules.ts";
import type { Use } from "../src/shared/protocol.ts";
import { type FakeCloud, fakeCloud } from "./cloud/fake.ts";
import { movedClock, tempDir } from "./fixtures.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SIX = 6 * HOUR;
const TAG = "heatpipe-12345678";
const fakes: FakeCloud[] = [];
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
    const holds = { bases: {}, setup: {} };
    return { version: "1", inUse: this.busy, idleFor, building: this.building, runs: [], holds };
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
  off = async () => void this.toldOff++;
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
  const cloud = digitalOcean(fake.token, { api: fake.url, pause: 1 });
  const build = (): Keeper =>
    makeKeeper(account(o), {
      ...{ cloud, db, clock, tag: TAG },
      keys: async () => ["7"],
      fresh: async () => ({ hostKey: "ssh-ed25519 AAAA", userData: "" }),
      async reach(e: MachineEntry) {
        for (const until = clock.now() + slow.reach; clock.now() < until; ) await clock.sleep(1000);
        const box = boxes.get(e.name) ?? new Box(e.name, clock);
        boxes.set(e.name, box);
        return box;
      },
      isWaitedFor: (name) => waiting.has(name),
      notify: (title, text) => void notes.push(`${title}: ${text}`),
    });
  const s = {
    ...{ clock, fake, db, cloud, boxes, notes, said, waiting, slow, build, dir },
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

// Killed at any moment, and started again: afterwards there is one machine or none, and it is in the record.
const steps = 14;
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
        if (!["addMachine", "changeMachine", "dropMachine"].includes(`${String(key)}`)) return f;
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
      reach: async (e) => new Box(e.name, s.clock),
      isWaitedFor: () => false,
      notify: () => {},
    });
    try {
      await dying.need({ maxMs: SIX, say() {} });
      for (let i = 0; i < 70; i++) {
        s.clock.pass(10_000);
        await dying.tick();
      }
    } catch (e) {
      if (!(e instanceof Dead)) throw e;
    }
    const recorded = s.db.machines().map((m) => m.name);
    for (const name of s.names()) expect([at, recorded]).toEqual([at, expect.arrayContaining([name])]);
    s.keeper = s.build();
    await s.pass(90 * MIN, 30_000);
    expect([at, s.names(), s.db.machines()]).toEqual([at, [], []]);
  }
  expect(reached).toBeGreaterThan(9);
});
class Dead extends Error {}
