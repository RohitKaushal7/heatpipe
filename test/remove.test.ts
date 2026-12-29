import { afterAll, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { CloudRefused, CloudUnreachable } from "../src/laptop/cloud.ts";
import { type ImageEntry, openDb } from "../src/laptop/db.ts";
import { digitalOcean } from "../src/laptop/digitalocean.ts";
import { makeMachine, ownKey } from "../src/laptop/make.ts";
import { lookAt, removeImage, removeMachine } from "../src/laptop/remove.ts";
import { type FakeCloud, fakeCloud } from "./cloud/fake.ts";
import { movedClock, sh, tempDir } from "./fixtures.ts";

const MIN = 60_000;
const TAG = "heatpipe-12345678";
const SIZE = { slug: "c-16", cpus: 16, memory: 32768, disk: 200, price: 0.5, regions: ["blr1"] };
const fakes: FakeCloud[] = [];
afterAll(() => {
  for (const f of fakes) f.stop();
});

async function start() {
  const clock = movedClock();
  const fake = fakeCloud({ clock });
  fakes.push(fake);
  const db = openDb(await tempDir());
  const d = { cloud: digitalOcean(fake.token, { api: fake.url, pause: 1 }), db, clock };
  let keys = 0;
  const fresh = async () => ({ hostKey: `ssh-ed25519 KEY${++keys}`, userData: "#cloud-config\n{}" });
  const make = (cloud = d.cloud) =>
    makeMachine(
      { ...d, cloud },
      {
        account: "work",
        tag: TAG,
        size: SIZE,
        region: "blr1",
        image: "ubuntu-24-04-x64",
        keys: ["7"],
        fresh,
      },
    );
  const deletes = () => fake.calls.filter((c) => c.startsWith("DELETE"));
  return { clock, fake, db, d, make, deletes };
}
type Setup = Awaited<ReturnType<typeof start>>;
const only = (s: Setup) => [...s.fake.machines.values()][0]!;

test("a machine is in the record before the cloud is asked, and complete afterwards", async () => {
  const s = await start();
  let recorded: unknown;
  s.fake.hooks.before = (call) => {
    if (call === "POST /v2/droplets") recorded = s.db.machines().map((m) => ({ id: m.id, state: m.state, tag: m.tag }));
  };
  const e = await s.make();
  expect(recorded).toEqual([{ id: null, state: "starting", tag: TAG }]);
  expect(e.name).toMatch(/^heatpipe-[a-z]{6}$/);
  expect(e).toMatchObject({ id: `${only(s).id}`, account: "work", price: 0.5, hostKey: "ssh-ed25519 KEY1" });
  expect(s.db.machines()).toEqual([e]);
  expect(only(s)).toMatchObject({ name: e.name, tags: ["heatpipe", TAG], keys: [7] });
});

test("a lost answer: the machine is found by its name and used", async () => {
  const s = await start();
  s.fake.next.loseAnswer = "POST /v2/droplets";
  const e = await s.make();
  expect(s.fake.machines.size).toBe(1);
  expect(e.id).toBe(`${only(s).id}`);
  expect(s.db.machines().length).toBe(1);
});

test("a lost answer, and not in the list for 3 minutes: another is made, and the first is deleted when it turns up", async () => {
  const s = await start();
  s.fake.next.loseAnswer = "POST /v2/droplets";
  s.fake.next.listAfter = 3 * MIN;
  const before = s.clock.now();
  const making = s.make();
  s.fake.hooks.before = (call) => {
    if (call === "POST /v2/droplets" && s.fake.machines.size === 1) s.fake.next.listAfter = 0;
  };
  const e = await making;
  expect(s.clock.now() - before).toBeGreaterThanOrEqual(2 * MIN);
  const first = s.db.machines().find((m) => m.name !== e.name)!;
  expect(first).toMatchObject({ state: "maybe", id: null });
  expect(await lookAt(first, s.d)).toBe("absent");
  s.clock.pass(2 * MIN);
  expect(await lookAt(first, s.d)).toBe("on");
  expect(await removeMachine(first.name, s.d, { why: "turned up late" })).toBe("gone");
  expect([...s.fake.machines.values()].map((m) => m.name)).toEqual([e.name]);
  expect(s.db.machines().map((m) => m.name)).toEqual([e.name]);
});

test("a refusal leaves no entry and costs nothing", async () => {
  const s = await start();
  s.fake.next.refuse = { path: "POST /v2/droplets", status: 422, message: "This size is currently restricted" };
  const e = await s.make().catch((e) => e);
  expect(e).toBeInstanceOf(CloudRefused);
  expect(e.message).toContain("currently restricted");
  expect(s.db.machines()).toEqual([]);
  expect(s.db.spent("work", s.clock.now() + 60 * MIN)).toBe(0);
});

test("without a network it says so at once and leaves no entry", async () => {
  const s = await start();
  s.fake.next.portal = "ok";
  const before = s.clock.now();
  expect(await s.make().catch((e) => e)).toBeInstanceOf(CloudUnreachable);
  expect(s.clock.now()).toBe(before);
  expect(s.db.machines()).toEqual([]);
});

test("the cloud goes away right after it was asked: one entry that may exist, and no second try", async () => {
  const s = await start();
  s.fake.next.loseAnswer = "POST /v2/droplets";
  s.fake.hooks.before = (call) => {
    if (call === "POST /v2/droplets") s.fake.next.portal = "ok";
  };
  expect(await s.make().catch((e) => e)).toBeInstanceOf(CloudUnreachable);
  expect(s.db.machines()).toMatchObject([{ state: "maybe", id: null }]);
  expect(s.fake.machines.size).toBe(1);
});

test("deletes ours, asks until it is gone, then drops the entry and stops the count", async () => {
  const s = await start();
  const e = await s.make();
  s.clock.pass(30 * MIN);
  expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("gone");
  expect(s.fake.machines.size).toBe(0);
  expect(s.db.machines()).toEqual([]);
  expect(s.fake.calls.at(-1)).toBe(`GET /v2/droplets/${e.id}`);
  expect(s.db.spent("work", s.clock.now() + 60 * MIN)).toBeCloseTo(0.25, 2);
});

const spoiled: [string, (s: Setup) => void][] = [
  ["name", (s) => void Object.assign(only(s), { name: "production-db" })],
  ["tag", (s) => void Object.assign(only(s), { tags: ["heatpipe", "heatpipe-87654321"] })],
  ["tags at all", (s) => void Object.assign(only(s), { tags: [] })],
  [
    "id",
    (s) => {
      const other = s.fake.plant({ name: "production-db", tags: ["db"] });
      s.fake.machines.delete(`${only(s).id}`);
      s.db.changeMachine(s.db.machines()[0]!.name, { id: `${other.id}` });
    },
  ],
];
for (const [what, spoil] of spoiled)
  test(`never deletes when the ${what} doesn't match, also when it matched a moment ago`, async () => {
    const s = await start();
    const e = await s.make();
    expect(await lookAt(e, s.d)).toBe("on");
    spoil(s);
    if (what === "tags at all") {
      // (so it looks for a few seconds while the cloud deletes it. Longer than that, it was somebody)
      expect(await lookAt(s.db.machine(e.name)!, s.d)).toBe("fading");
      expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("asked");
      s.clock.pass(2 * MIN);
    }
    expect(await lookAt(s.db.machine(e.name)!, s.d)).toBe("mismatch");
    expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("mismatch");
    expect(await removeMachine(e.name, s.d, { why: "sleep", trustRecentMatch: true })).toBe("unreachable");
    expect(s.deletes()).toEqual([]);
    expect(s.db.machine(e.name)).not.toBeNull();
  });

test("one that the cloud says is going is left alone, and forgotten as soon as it is gone", async () => {
  const s = await start();
  const e = await s.make();
  const going = {
    ...s.d,
    cloud: { ...s.d.cloud, get: async (id: string) => ({ ...(await s.d.cloud.get(id))!, status: "going" as const }) },
  };
  expect(await lookAt(e, going)).toBe("fading");
  expect(await removeMachine(e.name, going, { why: "idle" })).toBe("asked");
  expect(s.deletes()).toEqual([]);
  s.fake.machines.clear();
  expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("gone");
  expect(s.db.machines()).toEqual([]);
});

test("an answer about another machine than the one asked for counts as no match", async () => {
  const s = await start();
  const e = await s.make();
  const cloud = { ...s.d.cloud, get: async (id: string) => ({ ...(await s.d.cloud.get(id))!, id: "666" }) };
  expect(await removeMachine(e.name, { ...s.d, cloud }, { why: "idle" })).toBe("mismatch");
  expect(s.deletes()).toEqual([]);
});

test("when the look before a delete fails, the delete isn't sent", async () => {
  const s = await start();
  const e = await s.make();
  s.fake.next.refuse = { path: "GET", status: 403, message: "no reading today" };
  expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("denied");
  expect(s.deletes()).toEqual([]);
});

test("never deletes a machine with our tag that isn't in the record", async () => {
  const s = await start();
  s.fake.plant({ name: "heatpipe-strays", tags: ["heatpipe", TAG] });
  await expect(removeMachine("heatpipe-strays", s.d, { why: "idle" })).rejects.toThrow("record");
  expect(s.deletes()).toEqual([]);
});

test("another laptop's machine of the same name is left alone", async () => {
  const s = await start();
  s.fake.next.loseAnswer = "POST /v2/droplets";
  const making = s.make();
  s.fake.hooks.before = (call) => {
    if (call.startsWith("GET /v2/droplets?") && s.fake.machines.size === 1) {
      only(s).tags = ["heatpipe", "heatpipe-87654321"]; // (so what is found by name isn't ours)
    }
  };
  const e = await making;
  expect(s.fake.machines.size).toBe(2);
  expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("gone");
  expect([...s.fake.machines.values()][0]!.tags).toContain("heatpipe-87654321");
});

test("a login page instead of the cloud: nothing is forgotten", async () => {
  const s = await start();
  const e = await s.make();
  s.clock.pass(60 * MIN);
  for (const portal of ["ok", "missing", "json", "away"] as const) {
    s.fake.next.portal = portal;
    expect(await lookAt(e, s.d)).toBe("unreachable");
    expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("unreachable");
  }
  expect(s.db.machine(e.name)).not.toBeNull();
});

test("a revoked token: refused, the reason is in the record, and the entry stays", async () => {
  const s = await start();
  const e = await s.make();
  s.fake.next.refuse = { path: "DELETE", status: 403, message: "You are not authorized to perform this operation" };
  expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("refused");
  expect(s.db.machine(e.name)!.refused).toContain("not authorized");
  s.fake.next.refuse = undefined;
  expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("gone");
});

test("a machine that is busy for a moment is asked again before that counts as refused", async () => {
  const s = await start();
  const e = await s.make();
  s.fake.next.refuse = {
    path: "DELETE",
    status: 422,
    message: "Droplet already has a pending event.",
    id: "unprocessable_entity",
  };
  let asked = 0;
  s.fake.hooks.before = (call) => {
    if (call.startsWith("DELETE") && ++asked === 3) s.fake.next.refuse = undefined;
  };
  expect(await removeMachine(e.name, s.d, { why: "idle" })).toBe("gone");
  expect(asked).toBe(3);
});

test("at the sleep signal the delete goes out without reading first, if the match is under a minute old", async () => {
  const s = await start();
  const e = await s.make();
  expect(await lookAt(e, s.d)).toBe("on");
  s.fake.calls.length = 0;
  s.clock.pass(59_000);
  expect(await removeMachine(e.name, s.d, { why: "sleep", trustRecentMatch: true })).toBe("asked");
  expect(s.fake.calls).toEqual([`DELETE /v2/droplets/${e.id}`]);
  expect(s.db.machine(e.name)).not.toBeNull(); // (whether it arrived is seen on waking)
});

test("with an older match, or none, it isn't sent", async () => {
  const s = await start();
  const e = await s.make();
  await lookAt(e, s.d);
  s.fake.calls.length = 0;
  s.clock.pass(61_000);
  expect(await removeMachine(e.name, s.d, { why: "sleep", trustRecentMatch: true })).toBe("unreachable");
  expect(s.fake.calls).toEqual([]);
});

test("one that was just made and isn't listed yet isn't dropped from the record", async () => {
  const s = await start();
  s.fake.next.listAfter = MIN;
  const e = await s.make();
  expect(await removeMachine(e.name, s.d, { why: "down" })).toBe("asked");
  expect(s.db.machine(e.name)).not.toBeNull();
  s.clock.pass(MIN);
  expect(await removeMachine(e.name, s.d, { why: "down" })).toBe("gone");
  expect(s.fake.machines.size).toBe(0);
});

test("an image is deleted only if it is in the record with that name and number", async () => {
  const s = await start();
  const image = (name: string, id: string | null): ImageEntry => ({
    name,
    account: "work",
    id,
    state: "ready",
    madeAt: 0,
    bytes: 5e9,
    minDisk: 200,
    region: "blr1",
    holds: { bases: {}, setup: {} },
  });
  const put = (name: string) => {
    const id = s.fake.images.size + 1;
    s.fake.images.set(name, { id, name, bytes: 5e9, minDisk: 200, region: "blr1", readyAt: 0 });
    return `${id}`;
  };
  const ours = put(`${TAG}-20270115-120000`);
  const nobodys = put("golden-production-image");
  await expect(removeImage("golden-production-image", s.d)).rejects.toThrow("record");
  s.db.addImage(image(`${TAG}-20270114-120000`, nobodys)); // (an id that belongs to something else)
  expect(await removeImage(`${TAG}-20270114-120000`, s.d)).toBe("mismatch");
  expect(s.deletes()).toEqual([]);
  s.db.addImage(image(`${TAG}-20270115-120000`, null)); // (found by its name)
  expect(await removeImage(`${TAG}-20270115-120000`, s.d)).toBe("gone");
  expect(s.deletes()).toEqual([`DELETE /v2/images/${ours}`]);
  expect([...s.fake.images.keys()]).toEqual(["golden-production-image"]);
});

test("nothing else in heatpipe can delete", async () => {
  const found: string[] = [];
  for await (const file of new Bun.Glob("src/**/*.ts").scan(`${import.meta.dir}/..`)) {
    if (/\/(remove|digitalocean|oracle|cloud)\.ts$/.test(file)) continue;
    const text = await Bun.file(`${import.meta.dir}/../${file}`).text();
    // The watcher runs at Cloudflare, by rules of its own (test/watcher.test.ts). Here it is only ever a text to send there.
    if (file.endsWith("watcher/worker.ts")) continue;
    for (const m of text.matchAll(/watcher\/worker\.ts"(.*)/g))
      if (!m[1]!.includes('type: "text"')) found.push(`${file} runs the watcher`);
    for (const m of text.matchAll(/\.(remove|removeImage)\(|["'`]DELETE["'`]/g)) found.push(`${file}: ${m[0]}`);
  }
  expect(found).toEqual([]);
});

test("heatpipe has an SSH key of its own, made once, for this user only", async () => {
  const dir = await tempDir();
  const [a, b] = await Promise.all([ownKey(dir), ownKey(dir)]);
  expect(a).toEqual(b);
  expect(a.public).toMatch(/^ssh-ed25519 \S+ heatpipe$/);
  expect((await stat(a.file)).mode & 0o777).toBe(0o600);
  expect(sh(dir, "ssh-keygen", "-y", "-f", a.file)).toBe(a.public);
});

test("a machine that is made after the record gave it up is put back in it, to be deleted", async () => {
  const s = await start();
  const create = async (o: Parameters<typeof s.d.cloud.create>[0]) => {
    const id = await s.d.cloud.create(o);
    s.db.dropMachine(o.name, "it took too long", s.clock.now());
    return id;
  };
  await expect(s.make({ ...s.d.cloud, create })).rejects.toThrow("took too long");
  const [e] = s.db.machines();
  expect(e).toMatchObject({ id: `${only(s).id}`, state: "maybe" });
  expect(await removeMachine(e!.name, s.d, { why: "idle" })).toBe("gone");
  expect(s.fake.machines.size).toBe(0);
});
