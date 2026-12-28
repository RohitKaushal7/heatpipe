import { afterEach, expect, test } from "bun:test";
import { type Asked, check } from "../src/laptop/check.ts";
import { type ImageEntry, openDb } from "../src/laptop/db.ts";
import { digitalOcean } from "../src/laptop/digitalocean.ts";
import { makeMachine } from "../src/laptop/make.ts";
import type { Use } from "../src/shared/protocol.ts";
import { type FakeCloud, fakeCloud } from "./cloud/fake.ts";
import { movedClock, tempDir } from "./fixtures.ts";

const MIN = 60_000;
const TAG = "heatpipe-12345678";
const SIZE = { slug: "c-16", cpus: 16, memory: 32768, disk: 200, price: 0.5, regions: ["blr1"] };
const fakes: FakeCloud[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

async function start() {
  const clock = movedClock();
  const fake = fakeCloud({ clock });
  fakes.push(fake);
  const db = openDb(await tempDir());
  const cloud = digitalOcean(fake.token, { api: fake.url, pause: 1 });
  const fresh = async () => ({ hostKey: "ssh-ed25519 AAAA", userData: "" });
  const want = { account: "work", tag: TAG, size: SIZE, region: "blr1", image: "ubuntu-24-04-x64", keys: ["7"], fresh };
  const e = await makeMachine({ cloud, db, clock }, want);
  // What its runner would say; null is silence.
  const runner = { says: null as Partial<Use> | null, agrees: true, asked: 0, closed: 0 };
  const reach = async (): Promise<Asked | null> => {
    runner.asked++;
    if (!runner.says) return null;
    const none = { version: "1", inUse: false, idleFor: 0, building: false, runs: [], holds: { bases: {}, setup: {} } };
    return {
      use: { ...none, ...runner.says },
      async close() {
        runner.closed++;
        return runner.agrees;
      },
      stop() {},
    };
  };
  const s = { clock, fake, db, cloud, e, runner, idleOf: 10 * MIN };
  return {
    ...s,
    up: (heard: { inUse: boolean; ago: number }) =>
      db.changeMachine(e.name, {
        state: "up",
        heard: { at: clock.now() - heard.ago, inUse: heard.inUse, usedAt: clock.now() - heard.ago },
      }),
    check: () => check({ cloudFor: async () => ({ cloud, idle: 10 * MIN }), db, clock, reach }),
    left: () => [...fake.machines.values()].map((m) => m.name),
  };
}

test("an idle machine is deleted, 2 minutes later than the daemon would have", async () => {
  const s = await start();
  s.up({ inUse: false, ago: 0 });
  s.runner.says = { idleFor: 11.9 * MIN };
  expect(await s.check()).toEqual([]);
  expect(s.left()).toEqual([s.e.name]);
  s.runner.says = { idleFor: 12 * MIN };
  expect(await s.check()).toEqual([expect.stringContaining(s.e.name)]);
  expect([s.left(), s.db.machines()]).toEqual([[], []]);
});

test("one in use or building is left alone, whatever the record says", async () => {
  for (const says of [
    { inUse: true, idleFor: 60 * MIN },
    { building: true, idleFor: 60 * MIN },
  ]) {
    const s = await start();
    s.up({ inUse: false, ago: 500 * MIN });
    s.runner.says = says;
    expect(await s.check()).toEqual([]);
    expect(s.left()).toEqual([s.e.name]);
  }
});

test("a run that reached it a moment ago keeps it", async () => {
  const s = await start();
  s.up({ inUse: false, ago: 0 });
  s.runner.says = { idleFor: 60 * MIN };
  s.runner.agrees = false;
  expect(await s.check()).toEqual([]);
  expect([s.left(), s.runner.closed]).toEqual([[s.e.name], 1]);
});

test("a silent runner is asked for 2 minutes; then the record decides", async () => {
  for (const [heard, goes] of [
    [{ inUse: false, ago: 9 * MIN }, false],
    [{ inUse: false, ago: 15 * MIN }, true],
    [{ inUse: true, ago: 50 * MIN }, false],
    [{ inUse: true, ago: 65 * MIN }, true],
  ] as const) {
    const s = await start();
    s.up(heard);
    const before = s.clock.now();
    await s.check();
    expect([heard, s.left().length]).toEqual([heard, goes ? 0 : 1]);
    expect(s.clock.now() - before).toBeGreaterThanOrEqual(2 * MIN);
    expect(s.runner.asked).toBeGreaterThan(5);
  }
});

test("a machine that never answered goes 17 minutes after it was made", async () => {
  const s = await start();
  s.clock.pass(10 * MIN);
  await s.check();
  expect(s.left().length).toBe(1);
  s.clock.pass(6 * MIN);
  await s.check();
  expect(s.left()).toEqual([]);
});

test("one whose creation got no answer is found by its name and deleted", async () => {
  const s = await start();
  s.db.changeMachine(s.e.name, { id: null, state: "maybe" });
  await s.check();
  expect([s.left(), s.db.machines()]).toEqual([[], []]);
  expect(s.runner.asked).toBe(0);
});

test("one that is being saved is kept until its image is there, or for 17 minutes", async () => {
  const image = (name: string): ImageEntry => ({
    ...{ name, account: "work", id: null, state: "saving", madeAt: 0, bytes: 0, minDisk: 200, region: "blr1" },
    ...{ holds: { bases: {}, setup: {} }, updatedAt: 0 },
  });
  for (const ready of [true, false]) {
    const s = await start();
    const name = `${TAG}-20270115-120000`;
    s.db.addImage(image(name));
    s.fake.next.saveTakes = ready ? 5 * MIN : 500 * MIN;
    await s.cloud.save(s.e.id!, name);
    s.db.changeMachine(s.e.name, { state: "saving", savingAt: s.clock.now(), image: name });
    [...s.fake.machines.values()][0]!.status = "off";
    s.clock.pass(4 * MIN);
    await s.check();
    expect(s.left().length).toBe(1);
    s.clock.pass(2 * MIN);
    await s.check();
    expect([ready, s.left().length]).toEqual([ready, ready ? 0 : 1]);
    s.clock.pass(11.5 * MIN);
    await s.check();
    expect(s.left().length).toBe(0);
  }
});

test("a switched-off machine goes at once", async () => {
  const s = await start();
  s.up({ inUse: true, ago: 0 });
  [...s.fake.machines.values()][0]!.status = "off";
  await s.check();
  expect(s.left()).toEqual([]);
  expect(s.runner.asked).toBe(0);
});

test("one that someone else deleted is forgotten, and that is nothing to tell", async () => {
  const s = await start();
  s.up({ inUse: true, ago: 0 });
  s.fake.machines.clear();
  s.clock.pass(5 * MIN);
  expect(await s.check()).toEqual([]);
  expect(s.db.machines()).toEqual([]);
});

test("right after waking there is no network: nothing is deleted or forgotten, and it doesn't hang", async () => {
  const s = await start();
  s.up({ inUse: true, ago: 500 * MIN });
  s.fake.next.portal = "ok";
  const before = s.clock.now();
  expect(await s.check()).toEqual([]);
  expect(s.clock.now() - before).toBeLessThan(MIN);
  expect(s.db.machines().length).toBe(1);
});

test("without a token, or with a refused delete, it says so", async () => {
  const s = await start();
  s.up({ inUse: false, ago: 60 * MIN });
  const reach = async () => null;
  const said = await check({ cloudFor: async () => null, db: s.db, clock: s.clock, reach });
  expect(said).toEqual([expect.stringContaining("token")]);
  s.runner.says = { idleFor: 60 * MIN };
  s.fake.next.refuse = { path: "DELETE", status: 403, message: "not today" };
  expect(await s.check()).toEqual([expect.stringContaining("not today")]);
});
