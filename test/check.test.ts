import { afterEach, expect, test } from "bun:test";
import { type Asked, check } from "../src/laptop/check.ts";
import type { Cloud } from "../src/laptop/cloud.ts";
import { type ImageEntry, openDb } from "../src/laptop/db.ts";
import { digitalOcean } from "../src/laptop/digitalocean.ts";
import { makeMachine } from "../src/laptop/make.ts";
import { identity } from "../src/laptop/process.ts";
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
  const runner = {
    ...{ says: null as Partial<Use> | null, agrees: true, asked: 0, closed: 0 },
    ...{ reopened: 0, cancelled: [] as string[], off: 0 },
  };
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
      reopen: async () => void runner.reopened++,
      cancel: async (id) => {
        runner.cancelled.push(id);
        runner.says = { idleFor: 0 };
        return true;
      },
      off: async () => void runner.off++,
      stop() {},
    };
  };
  const another = () => makeMachine({ cloud, db, clock }, want);
  const s = { clock, fake, db, cloud, e, runner, another, idleOf: 10 * MIN };
  return {
    ...s,
    up: (heard: { inUse: boolean; ago: number }) =>
      db.changeMachine(e.name, {
        ...{ state: "up", address: "192.0.2.77" },
        heard: { at: clock.now() - heard.ago, inUse: heard.inUse, usedAt: clock.now() - heard.ago },
      }),
    reach,
    check: (o: { cloud?: Cloud; reach?: () => Promise<Asked | "let in" | null>; daemon?: boolean } = {}) =>
      check({
        cloudFor: async () => ({ cloud: o.cloud ?? cloud, idle: 10 * MIN, extraIdle: 2 * MIN, maxRun: 360 * MIN }),
        ...{ db, clock, reach: o.reach ?? reach, hasDaemon: () => o.daemon ?? false },
      }),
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
    holds: { bases: {}, setup: {} },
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
  const said = await check({ cloudFor: async () => null, db: s.db, clock: s.clock, reach, hasDaemon: () => false });
  expect(said).toEqual([expect.stringContaining("token")]);
  s.runner.says = { idleFor: 60 * MIN };
  s.fake.next.refuse = { path: "DELETE", status: 403, message: "not today" };
  expect(await s.check()).toEqual([expect.stringContaining("not today")]);
});

test("a run whose command no longer exists is ended, so that its result doesn't hold the machine while there is no daemon", async () => {
  const s = await start();
  s.up({ inUse: true, ago: 0 });
  const run = { machine: s.e.name, project: "p", command: "pnpm test", pid: 999_999_999, at: s.clock.now() };
  s.db.startRun({ ...run, id: "abc123", pidStart: identity(process.pid)! });
  s.runner.says = { inUse: true, runs: [{ id: "abc123", project: "p", state: "waiting", for: 60 * MIN }] };
  await s.check();
  expect([s.runner.cancelled, s.db.openRuns(), s.left().length]).toEqual([["abc123"], [], 1]);
  s.runner.says = { idleFor: 15 * MIN };
  await s.check();
  expect(s.left()).toEqual([]);
});

test("one whose command lives, or a folder that is kept, is left as it is", async () => {
  const s = await start();
  s.up({ inUse: true, ago: 0 });
  const run = { machine: s.e.name, project: "p", command: "x", at: s.clock.now() };
  s.db.startRun({ ...run, id: "aaaaaa", pid: process.pid, pidStart: identity(process.pid)! });
  s.db.startRun({ ...run, id: "bbbbbb", pid: 999_999_999, pidStart: "1" });
  s.db.endRun("bbbbbb", { code: 1, at: s.clock.now() - 10 * MIN });
  // In a sandbox with process numbers of its own: as long as there is a daemon, that one knows better.
  s.db.startRun({ ...run, id: "cccccc", pid: 7, pidStart: "123@99" });
  const listed = { project: "p", for: MIN };
  s.runner.says = {
    inUse: true,
    runs: [
      { ...listed, id: "aaaaaa", state: "running" },
      { ...listed, id: "bbbbbb", state: "kept" },
      { ...listed, id: "cccccc", state: "running" },
    ],
  };
  await s.check({ daemon: true });
  expect(s.runner.cancelled).toEqual([]);
  await s.check({ daemon: false });
  expect(s.runner.cancelled).toEqual(["cccccc"]);
});

test("a token that isn't accepted any more is said, and an idle machine told to go off", async () => {
  const s = await start();
  s.up({ inUse: false, ago: MIN });
  s.runner.says = { idleFor: MIN };
  s.fake.next.refuse = { path: "", status: 401, message: "Unable to authenticate you", id: "Unauthorized" };
  expect(await s.check()).toEqual([expect.stringContaining("token")]);
  expect(s.runner.off).toBe(0);
  s.runner.says = { idleFor: 20 * MIN };
  expect((await s.check()).length).toBe(1);
  expect([s.runner.off, s.left().length]).toEqual([1, 1]);
});

test("with a token for another team a machine whose runner answers isn't forgotten", async () => {
  const s = await start();
  s.up({ inUse: true, ago: 0 });
  s.runner.says = { inUse: true };
  s.clock.pass(5 * MIN);
  const other = await start();
  expect(await s.check({ cloud: other.cloud })).toEqual([expect.stringContaining("team")]);
  expect([s.left(), s.db.machines().length]).toEqual([[s.e.name], 1]);
});

test("nor is one that lets us in while its runner doesn't answer, as when it is being set up again", async () => {
  const s = await start();
  s.up({ inUse: true, ago: 0 });
  s.clock.pass(5 * MIN);
  const other = await start();
  const reach = async () => "let in" as const;
  expect(await s.check({ cloud: other.cloud, reach })).toEqual([expect.stringContaining("team")]);
  expect([s.left(), s.db.machines().length]).toEqual([[s.e.name], 1]);
  expect(await s.check({ cloud: other.cloud, reach: async () => null })).toEqual([]);
  expect(s.db.machines()).toEqual([]);
});

test("a delete that doesn't get through opens the machine again", async () => {
  const s = await start();
  s.up({ inUse: false, ago: 0 });
  s.runner.says = { idleFor: 20 * MIN };
  const reach = async () => {
    const asked = (await s.reach())!;
    const close = async () => {
      s.fake.next.portal = "ok";
      return asked.close();
    };
    return { ...asked, close };
  };
  await s.check({ reach });
  expect([s.runner.closed, s.runner.reopened, s.left().length]).toEqual([1, 1, 1]);
});

test("the laptop sleeps in the middle of a check: the runner still gets its 2 minutes", async () => {
  const s = await start();
  s.up({ inUse: true, ago: MIN });
  let asked = 0;
  const reach = async (): Promise<Asked | null> => {
    asked++;
    if (asked === 1) s.clock.asleep(3 * 60 * MIN); // (the lid closes during the first question)
    return asked < 6 ? null : s.reach(); // (right after waking ssh isn't through yet)
  };
  s.runner.says = { inUse: true };
  await s.check({ reach });
  expect([asked, s.left()]).toEqual([6, [s.e.name]]);
});

test("a machine that the cloud is just deleting is nothing to tell", async () => {
  const s = await start();
  s.up({ inUse: false, ago: 20 * MIN });
  s.fake.next.fades = 8000;
  await s.cloud.remove(s.e.id!);
  expect(await s.check()).toEqual([]);
  s.clock.pass(MIN);
  expect(await s.check()).toEqual([]);
  expect(s.db.machines()).toEqual([]);
});

test("an extra machine is deleted after its own idle time also when only the check is there, and the first one isn't", async () => {
  const s = await start();
  s.clock.pass(5 * MIN);
  const extra = await s.another();
  for (const { name } of s.db.machines())
    s.db.changeMachine(name, {
      ...{ state: "up", address: "192.0.2.77" },
      heard: { at: s.clock.now(), inUse: false, usedAt: s.clock.now() },
    });
  s.runner.says = { idleFor: 3.9 * MIN };
  expect(await s.check()).toEqual([]); // (the check is two minutes more patient than the daemon)
  s.runner.says = { idleFor: 4.1 * MIN };
  expect(await s.check()).toEqual([expect.stringContaining(extra.name)]);
  expect(s.left()).toEqual([s.e.name]);
  // Alone it is the first, whatever it was.
  expect(await s.check()).toEqual([]);
  s.runner.says = { idleFor: 12.1 * MIN };
  await s.check();
  expect(s.left()).toEqual([]);
});
