import { afterEach, expect, test } from "bun:test";
import { CloudRefused, CloudUnreachable } from "../src/laptop/cloud.ts";
import { openDb } from "../src/laptop/db.ts";
import { makeMachine, type Tools } from "../src/laptop/make.ts";
import { oracleCloud, readOracleKey } from "../src/laptop/oracle.ts";
import { lookAt, removeMachine } from "../src/laptop/remove.ts";
import { type FakeOracle, fakeOracle } from "./cloud/fake-oracle.ts";
import { movedClock, tempDir } from "./fixtures.ts";

const fakes: FakeOracle[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});
type Start = { size?: string; disk?: number; cores?: number; ads?: string[]; sleep?: (ms: number) => void };
function start(o: Start = {}) {
  const clock = movedClock();
  const fake = fakeOracle({ clock, cores: o.cores, ads: o.ads });
  fakes.push(fake);
  // (what it waits for passes on the fake's clock)
  const sleep = async (ms: number) => (o.sleep ? o.sleep(ms) : clock.pass(ms));
  const { size, disk } = o;
  return { fake, clock, cloud: oracleCloud(fake.token, { api: fake.url, sleep, now: clock.now, size, disk }) };
}
/** From the first call like this on, something else is the matter. */
function after(s: ReturnType<typeof start>, call: string, then: () => void): void {
  s.fake.hooks.after = (c) => {
    if (!c.startsWith(call)) return;
    s.fake.hooks.after = undefined;
    then();
  };
}
const TAG = "heatpipe-12345678";
const PUBLIC = "ssh-ed25519 AAAA heatpipe";
const want = async (s: ReturnType<typeof start>, o: { name?: string; size?: string; image?: string } = {}) => ({
  ...{ name: o.name ?? "heatpipe-abcdef", tags: ["heatpipe", TAG], size: o.size ?? "e5-16-32", region: "ap-test-1" },
  ...{ image: o.image ?? (await s.cloud.plain()), keys: [PUBLIC], userData: "#cloud-config\n{}" },
});
const launches = (s: ReturnType<typeof start>) => s.fake.calls.filter((c) => c === "POST /instances").length;
const deletes = (s: ReturnType<typeof start>) => s.fake.calls.filter((c) => c.startsWith("DELETE /instances"));
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e) => e,
  );

test("the stand-in checks signatures: with another private key nothing is answered", async () => {
  const s = start();
  const other = fakeOracle();
  fakes.push(other);
  const token = JSON.stringify({ ...s.fake.key, key: other.key.key });
  const wrong = oracleCloud(token, { api: s.fake.url, sleep: async () => {} });
  const e = await refusal(wrong.list(TAG));
  expect(e).toBeInstanceOf(CloudRefused);
  expect(e.status).toBe(401);
  expect(e.message).toContain("heatpipe init");
  expect(e.message).toContain("clock");
  expect(e.message).not.toContain("PRIVATE");
  expect(await s.cloud.list(TAG)).toEqual([]);
});

test("a machine is made, seen, switched off, saved, started again from that, and deleted", async () => {
  const s = start({ disk: 60 });
  const id = await s.cloud.create(await want(s));
  expect(await s.cloud.get(id)).toMatchObject({
    ...{ id, name: "heatpipe-abcdef", tags: ["heatpipe", TAG], status: "active", address: "192.0.2.77" },
    ...{ size: "e5-16-32", region: "ap-test-1" },
  });
  expect((await s.cloud.list(TAG)).map((m) => m.id)).toEqual([id]);
  expect(await s.cloud.list("heatpipe-other000")).toEqual([]);
  expect(s.fake.named("heatpipe-abcdef")!.asked).toMatchObject({
    ...{ shape: "VM.Standard.E5.Flex", shapeConfig: { ocpus: 8, memoryInGBs: 32 }, availabilityDomain: "test:AD-1" },
    sourceDetails: { sourceType: "image", bootVolumeSizeInGBs: 60, bootVolumeVpusPerGB: 20 },
    createVnicDetails: { subnetId: s.fake.key.subnet, assignPublicIp: true },
    metadata: { ssh_authorized_keys: PUBLIC, user_data: Buffer.from("#cloud-config\n{}").toString("base64") },
    instanceOptions: { areLegacyImdsEndpointsDisabled: true },
    agentConfig: { areAllPluginsDisabled: true },
  });
  await s.cloud.off(id);
  expect((await s.cloud.get(id))!.status).toBe("off");
  s.fake.next.copyTakes = 10_000;
  await s.cloud.save(id, `${TAG}-20270115-120000`);
  expect(await s.cloud.images()).toMatchObject([{ name: `${TAG}-20270115-120000`, ready: false }]);
  s.clock.pass(10_000);
  const [image] = await s.cloud.images();
  expect(image).toMatchObject({ bytes: 60e9, minDisk: 60, regions: ["ap-test-1"], ready: true });
  await s.cloud.remove(id);
  expect(await s.cloud.get(id)).toBeNull();
  expect(await s.cloud.list(TAG)).toEqual([]);
  await s.cloud.remove(id); // (already gone is as good as deleted)
  expect(deletes(s)[0]).toContain("preserveBootVolume=false");
  await s.cloud.create(await want(s, { name: "heatpipe-ghijkl", image: image!.id }));
  await s.cloud.removeImage(image!.id);
  expect(await s.cloud.images()).toEqual([]);
  await s.cloud.removeImage(image!.id);
});

const NAME = `${TAG}-20270115-120000`;
/** A machine was there, was saved, and is gone. */
async function saved() {
  const s = start();
  const id = await s.cloud.create(await want(s));
  await s.cloud.off(id);
  await s.cloud.save(id, NAME);
  await s.cloud.remove(id);
  expect((await s.cloud.images()).length).toBe(1); // (and by now the machine's own disk is gone)
  const next = (name: string) => want(s, { name, image: NAME }).then((w) => s.cloud.create(w));
  const { disks } = s.fake;
  return { ...s, next, disks };
}

test("a machine starts from the kept copy itself, and the next copy is made of it first", async () => {
  const s = await saved();
  const [kept] = [...s.fake.volumes.values()];
  s.fake.calls.length = 0;
  const id = await s.next("heatpipe-ghijkl");
  expect(s.fake.machines.get(id)!.disk).toBe(kept!.id); // (that one is filled, so it reads fast)
  const [copied, launched] = ["POST /bootVolumes", "POST /instances"].map((c) => s.fake.calls.indexOf(c));
  expect(copied!).toBeGreaterThan(-1);
  expect(launched!).toBeGreaterThan(copied!); // (of what it was before the machine wrote to it)
  expect((await s.cloud.images()).map((i) => [i.name, i.ready])).toEqual([[NAME, true]]);
  await s.cloud.remove(id);
  expect((await s.cloud.images()).length).toBe(1);
  expect(s.disks()).toEqual([NAME]); // (nothing piles up)
});

test("the disk of a machine that has just gone isn't taken for a copy, though Oracle still shows it", async () => {
  const s = await saved();
  Object.assign(s.fake.next, { goingTakes: 40_000, diskStays: 20_000 });
  const id = await s.next("heatpipe-ghijkl");
  const used = s.fake.machines.get(id)!.disk;
  await s.cloud.remove(id);
  for (const wait of [0, 40_000]) {
    s.clock.pass(wait);
    expect(s.fake.volumes.has(used)).toBe(true);
    expect((await s.cloud.images()).length).toBe(1);
    const next = await s.next(`heatpipe-after${wait ? "b" : "a"}`);
    expect(s.fake.machines.get(next)!.disk).not.toBe(used);
    await s.cloud.remove(next);
  }
});

test("two at once: the second starts from the copy that was made for later", async () => {
  const s = await saved();
  const [a, b] = [await s.next("heatpipe-ghijkl"), await s.next("heatpipe-mnopqr")];
  expect(s.fake.machines.get(a)!.disk).not.toBe(s.fake.machines.get(b)!.disk);
  expect((await s.cloud.images()).length).toBe(1);
});

test("a start that comes to nothing leaves the copies as they are, and the next one uses them", async () => {
  const s = await saved();
  s.fake.next.fullUnsaid = ["VM.Standard.E5.Flex", "VM.Standard.E4.Flex", "VM.Standard.E6.Flex"];
  expect((await refusal(s.next("heatpipe-ghijkl"))).message).toContain("no room");
  expect(s.disks()).toEqual([NAME, NAME]);
  s.fake.next.fullUnsaid = undefined;
  await s.next("heatpipe-mnopqr");
  expect(s.disks().sort()).toEqual([NAME, "heatpipe-mnopqr (Boot Volume)"].sort()); // (no third one was needed)
  expect((await s.cloud.images()).length).toBe(1);
});

test("without another copy the machine is made all the same, and there is nothing to start from afterwards", async () => {
  const s = await saved();
  s.fake.next.noCopies = true;
  const id = await s.next("heatpipe-ghijkl");
  expect((await s.cloud.get(id))!.status).toBe("active");
  expect(await s.cloud.images()).toEqual([]);
});

test("a copy that is only being made is waited for", async () => {
  const s = start();
  s.fake.next.copyTakes = 10_000;
  const id = await s.cloud.create(await want(s));
  await s.cloud.off(id);
  await s.cloud.save(id, NAME);
  const next = await s.cloud.create(await want(s, { name: "heatpipe-ghijkl", image: NAME, size: "e5-8-16" }));
  expect((await s.cloud.get(next))!.name).toBe("heatpipe-ghijkl");
  expect((await refusal(s.cloud.create(await want(s, { name: "heatpipe-mnopqr", image: "nothing" })))).status).toBe(
    404,
  );
});

test("only copies that heatpipe made are images, and only those are deleted", async () => {
  const s = await saved();
  const [kept] = [...s.fake.volumes.values()];
  s.fake.volumes.set("theirs", { ...kept!, id: "theirs", displayName: NAME, freeformTags: { team: "x" } });
  s.fake.volumes.set("plain", { ...kept!, id: "plain", displayName: "my data", freeformTags: {} });
  expect((await s.cloud.images()).map((i) => i.name)).toEqual([NAME]);
  await s.cloud.removeImage(NAME);
  expect([...s.fake.volumes.keys()].sort()).toEqual(["plain", "theirs"]);
  await s.cloud.removeImage("my data");
  expect([...s.fake.volumes.keys()].sort()).toEqual(["plain", "theirs"]);
});

test("one that is being deleted is going, and not off or gone yet; to delete it again is no error", async () => {
  const s = start();
  s.fake.next.goingTakes = 40_000;
  const id = await s.cloud.create(await want(s));
  await s.cloud.remove(id);
  expect((await s.cloud.get(id))!.status).toBe("going");
  await s.cloud.remove(id);
  s.clock.pass(40_000);
  expect(await s.cloud.get(id)).toBeNull();
});

test('"not there or not allowed" is never taken for gone, unless the list lacks it too', async () => {
  const s = start();
  const id = await s.cloud.create(await want(s));
  s.fake.next.deny = [`GET /instances/${id}`];
  expect(await refusal(s.cloud.get(id))).toBeInstanceOf(CloudUnreachable); // (the list has it)
  s.fake.next.deny = ["GET /instances"];
  const denied = await refusal(s.cloud.get(id));
  expect(denied).toBeInstanceOf(CloudRefused);
  expect(denied.status).toBe(403);
  expect((await refusal(s.cloud.list(TAG))).status).toBe(403);
  expect(await s.cloud.images()).toEqual([]);
  s.fake.next.deny = ["GET /bootVolumes"];
  expect((await refusal(s.cloud.images())).status).toBe(403);
  s.fake.next.deny = undefined;
  expect(await s.cloud.get("ocid1.instance.oc1.ap-test-1.neverwas")).toBeNull();
  s.fake.next.deny = [`DELETE /instances/${id}`];
  expect((await refusal(s.cloud.remove(id))).status).toBe(403);
});

test("250 machines in the compartment: the list is read to its last page, and only ours are named", async () => {
  const s = start();
  for (let i = 0; i < 250; i++) s.fake.plant({ displayName: `m-${i}`, freeformTags: i % 2 ? { heatpipe: TAG } : {} });
  expect((await s.cloud.list(TAG)).length).toBe(125);
});

test("a key that some of its servers don't know yet is tried again", async () => {
  const s = start();
  s.fake.next.unknownKey = 3;
  expect(await s.cloud.list(TAG)).toEqual([]);
});

test("a login page is no answer of Oracle's", async () => {
  const s = start();
  s.fake.next.portal = true;
  expect(await refusal(s.cloud.list(TAG))).toBeInstanceOf(CloudUnreachable);
  expect(await refusal(s.cloud.get("x"))).toBeInstanceOf(CloudUnreachable);
});

test("asked again after a lost answer there is one machine", async () => {
  const s = start();
  s.fake.next.loseAnswer = "POST /instances";
  const id = await s.cloud.create(await want(s));
  expect(s.fake.machines.size).toBe(1);
  expect(s.fake.named("heatpipe-abcdef")!.id).toBe(id);
});

test("without room for that kind it is another with the same numbers, and without room at all it says so once", async () => {
  const s = start();
  s.fake.next.full = ["VM.Standard.E5.Flex"];
  const id = await s.cloud.create(await want(s)); // (e6 has room, but this account can't have any)
  expect(s.fake.machines.get(id)).toMatchObject({
    shape: "VM.Standard.E4.Flex",
    shapeConfig: { ocpus: 8, memoryInGBs: 32 },
  });
  expect(launches(s)).toBe(1);
  s.fake.next.full.push("VM.Standard.E4.Flex", "VM.Standard.E6.Flex");
  const e = await refusal(s.cloud.create(await want(s, { name: "heatpipe-ghijkl" })));
  expect(e).toBeInstanceOf(CloudRefused);
  expect(e.message).toBe("Oracle has no room for a machine with 16 CPUs in ap-test-1 at the moment. Try again later.");
  expect(launches(s)).toBe(1); // (starts are counted, so none is spent on that)
});

test("room that is gone by the time it is asked for", async () => {
  const s = start();
  s.fake.next.fullUnsaid = ["VM.Standard.E5.Flex"];
  const id = await s.cloud.create(await want(s));
  expect(s.fake.machines.get(id)!.shape).toBe("VM.Standard.E4.Flex");
  expect(launches(s)).toBe(2);
});

test("a key that may not ask for the room or the limits starts what was wanted", async () => {
  const s = start();
  s.fake.next.deny = ["POST /computeCapacityReports", "GET /services/compute"];
  const id = await s.cloud.create(await want(s));
  expect(s.fake.machines.get(id)!.shape).toBe("VM.Standard.E5.Flex");
});

test("too many starts at the moment: it waits its turn, and gives up before the record does", async () => {
  const s = start();
  s.fake.next.tooMany = 3;
  const at = s.clock.now();
  await s.cloud.create(await want(s));
  expect(s.clock.now() - at).toBe(60_000);
  s.fake.next.tooMany = 1000;
  const e = await refusal(s.cloud.create(await want(s, { name: "heatpipe-ghijkl", size: "e5-8-16" })));
  expect(e.message).toContain("takes no more starts");
  expect(e).toBeInstanceOf(CloudRefused);
});

test("while the one before is on its way out, the next waits for its place", async () => {
  const s = start();
  Object.assign(s.fake.next, { goingTakes: 30_000, countsOn: 40_000, full: ["VM.Standard.E4.Flex"] });
  const id = await s.cloud.create(await want(s));
  await s.cloud.off(id);
  await s.cloud.save(id, "saved"); // (stopped, it still counts)
  expect((await refusal(s.cloud.create(await want(s, { name: "heatpipe-mnopqr" })))).message).toContain(
    "too few of them",
  );
  let isLate = false;
  const soon = s.cloud
    .room("e5-16-32", TAG, () => {
      isLate = true;
    })
    .then(() => want(s, { name: "heatpipe-ghijkl" }))
    .then((w) => s.cloud.create(w));
  while (!isLate) await Bun.sleep(1);
  expect(launches(s)).toBe(1);
  await s.cloud.remove(id);
  const next = await soon;
  expect(s.fake.machines.get(id)!.lifecycleState).toBe("TERMINATED");
  expect(s.fake.machines.get(next)!.displayName).toBe("heatpipe-ghijkl");
  expect(launches(s)).toBe(2);
});

test("more than the account may have is refused at once, and says how much that is", async () => {
  const s = start({ cores: 6 });
  const e = await refusal(s.cloud.create(await want(s)));
  expect(e).toBeInstanceOf(CloudRefused);
  expect(e.status).toBe(422);
  expect(e.message).toBe("This Oracle account can have 12 CPUs of that kind at a time, and 16 are asked for.");
  expect(launches(s)).toBe(0);
});

test("a refusal after a lost answer doesn't mean that nothing was made", async () => {
  for (const [what, then] of [
    ["too many", { tooMany: 1000 }],
    ["not known", { unknownKey: 1000 }],
  ] as const) {
    const s = start();
    const w = await want(s);
    s.fake.next.loseAnswer = "POST /instances";
    after(s, "POST /instances", () => Object.assign(s.fake.next, then));
    expect([what, await refusal(s.cloud.create(w))]).toEqual([what, expect.any(CloudUnreachable)]);
    expect(s.fake.machines.size).toBe(1); // (it was, and is found by its name)
  }
});

test("nor is a second one made elsewhere, when it isn't certain that there is none", async () => {
  const s = start();
  const w = await want(s);
  s.fake.next.loseAnswer = "POST /instances";
  after(s, "POST /instances", () => Object.assign(s.fake.next, { fullUnsaid: ["VM.Standard.E5.Flex"] }));
  s.fake.next.forgetTokens = true;
  expect(await refusal(s.cloud.create(w))).toBeInstanceOf(CloudUnreachable);
  expect(s.fake.machines.size).toBe(1);
});

test("a laptop that slept while it waited its turn doesn't ask any more", async () => {
  const s: ReturnType<typeof start> = start({ sleep: () => s.clock.pass(2 * 3_600_000) });
  const w = await want(s);
  s.fake.next.tooMany = 1;
  expect(await refusal(s.cloud.create(w))).toBeInstanceOf(CloudRefused);
  expect([launches(s), s.fake.machines.size]).toEqual([1, 0]);
});

test("all of a start together takes less than the two minutes after which the record gives it up", async () => {
  const s = start();
  const w = await want(s);
  s.fake.next.tooMany = 4;
  s.fake.next.fullUnsaid = ["VM.Standard.E5.Flex"];
  after(s, "POST /instances", () => {});
  const at = s.clock.now();
  s.fake.hooks.after = (c) => {
    if (c.startsWith("POST /instances 500")) s.fake.next.tooMany = 1000;
  };
  expect(await refusal(s.cloud.create(w))).toBeInstanceOf(CloudRefused);
  expect(s.clock.now() - at).toBeLessThanOrEqual(110_000);
});

test("a copy that is refused for the moment is asked for again, and one whose answer is lost isn't given up", async () => {
  const s = await saved();
  s.fake.next.tooMany = 1;
  after(s, "POST /bootVolumes", () => {});
  await s.next("heatpipe-ghijkl");
  expect((await s.cloud.images()).length).toBe(1);
  const id = s.fake.named("heatpipe-ghijkl")!.id;
  await s.cloud.off(id);
  s.fake.next.loseAnswer = "POST /bootVolumes";
  after(s, "POST /bootVolumes", () => Object.assign(s.fake.next, { tooMany: 1000 }));
  expect(await refusal(s.cloud.save(id, "another"))).toBeInstanceOf(CloudUnreachable);
  s.fake.next.tooMany = 0;
  expect((await s.cloud.images()).map((i) => i.name).sort()).toEqual([NAME, "another"].sort());
});

test("another laptop's machine that is stopped isn't waited for", async () => {
  const s = start();
  s.fake.next.full = ["VM.Standard.E4.Flex"];
  const theirs = await s.cloud.create({ ...(await want(s)), tags: ["heatpipe", "heatpipe-87654321"] });
  await s.cloud.off(theirs);
  const at = s.clock.now();
  let isLate = false;
  const e = await refusal(
    s.cloud.room("e5-16-32", TAG, () => {
      isLate = true;
    }),
  );
  expect(e.message).toContain("too few of them are free");
  expect([isLate, s.clock.now() - at]).toEqual([false, 0]);
});

test("with the kept disk where there is no room, the machine is made elsewhere from plain Ubuntu", async () => {
  const s = start({ ads: ["test:AD-1", "test:AD-2"] });
  const first = await s.cloud.create(await want(s));
  expect(s.fake.machines.get(first)!.availabilityDomain).toBe("test:AD-1");
  await s.cloud.off(first);
  await s.cloud.save(first, NAME);
  await s.cloud.remove(first);
  s.fake.next.fullAd = "test:AD-1";
  await s.cloud.room("e5-16-32", TAG, () => {});
  const id = await s.cloud.create(await want(s, { name: "heatpipe-ghijkl", image: NAME }));
  const m = s.fake.machines.get(id)!;
  expect([m.availabilityDomain, (m.asked.sourceDetails as { sourceType: string }).sourceType]).toEqual([
    "test:AD-2",
    "image",
  ]);
  expect((await s.cloud.images()).length).toBe(1);
  s.fake.next.fullAd = undefined;
  const back = await s.cloud.create(await want(s, { name: "heatpipe-mnopqr", image: NAME }));
  expect(s.fake.machines.get(back)!.availabilityDomain).toBe("test:AD-1");
});

test("a machine whose address can't be read is there all the same, and can be deleted", async () => {
  const s = start();
  s.fake.next.deny = ["GET /vnicAttachments"];
  const id = await s.cloud.create(await want(s));
  expect(await s.cloud.get(id)).toMatchObject({ id, address: null, status: "active" });
});

test("with a larger disk in the configuration, the next copy is as large", async () => {
  const s = await saved();
  const larger = oracleCloud(s.fake.token, { api: s.fake.url, sleep: async () => {}, now: s.clock.now, disk: 200 });
  await larger.create(await want(s, { name: "heatpipe-ghijkl", image: NAME }));
  expect((await larger.images())[0]).toMatchObject({ minDisk: 200 });
});

test("disks that nothing uses any more are told apart from those in use and those kept", async () => {
  const s = await saved();
  const id = await s.next("heatpipe-ghijkl");
  expect(await s.cloud.idleDisks()).toMatchObject([{ name: NAME, isSaved: true, bytes: 50e9 }]);
  // Somebody deletes the machine in Oracle's own pages, which keep the disk if they aren't told otherwise.
  const { disk } = s.fake.machines.get(id)!;
  s.fake.machines.get(id)!.lifecycleState = "TERMINATED";
  const left = (await s.cloud.idleDisks()).find((d) => !d.isSaved)!;
  expect(left).toEqual({ id: disk, name: "heatpipe-ghijkl", isSaved: false, bytes: 50e9 });
  await s.cloud.removeDisk(left.id);
  expect((await s.cloud.idleDisks()).map((d) => d.name)).toEqual([NAME]);
});

test("the sizes: those the account may have, and the one that somebody wrote down", async () => {
  const s = start({ size: "e5-10-64", disk: 100 });
  const sizes = await s.cloud.sizes();
  expect(sizes.filter((x) => x.isOffered).map((x) => x.slug)).toEqual([
    ...["e5-4-8", "e5-8-16", "e5-12-24", "e5-16-32", "e5-24-48"],
  ]);
  expect(sizes.find((x) => x.slug === "e5-16-32")).toEqual({
    ...{ slug: "e5-16-32", cpus: 16, memory: 32768, disk: 100, price: 0.304, regions: ["ap-test-1"], isOffered: true },
  });
  expect(sizes.find((x) => x.slug === "e5-10-64")).toMatchObject({ cpus: 10, price: 0.278, isOffered: false });
  expect((await start({ size: "e4-16-32", disk: 50 }).cloud.sizes()).find((x) => x.slug === "e4-16-32")).toMatchObject({
    ...{ price: 0.248, disk: 50 },
  });
});

test("what the key may not do is named, and a good one lacks nothing", async () => {
  const s = start();
  expect(await s.cloud.missing()).toEqual([]);
  s.fake.next.deny = ["GET /subnets", "GET /bootVolumes"];
  expect(await s.cloud.missing()).toEqual(["disks", "the network"]);
  s.fake.next.deny = ["GET /services/compute", "POST /computeCapacityReports"];
  expect(await s.cloud.missing()).toEqual(["the account's limits", "Oracle's free capacity"]);
  expect(await s.cloud.account()).toMatchObject({ id: `ap-test-1/${s.fake.key.compartment}`, team: null });
});

test("a token that isn't one says what it lacks, and never shows the key", () => {
  const { user: _, subnet: __, ...rest } = start().fake.key;
  expect(() => readOracleKey(JSON.stringify(rest))).toThrow("user, subnet");
  expect(() => readOracleKey("dop_v1_something")).toThrow("isn't a key for Oracle");
});

/** With heatpipe's own record in front of it. */
async function recorded() {
  const s = start();
  const d: Tools = { cloud: s.cloud, clock: s.clock, db: openDb(await tempDir()) };
  const size = (await s.cloud.sizes()).find((x) => x.slug === "e5-16-32")!;
  const fresh = async () => ({ hostKey: "ssh-ed25519 AAAA", userData: "" });
  const image = await s.cloud.plain();
  const e = await makeMachine(d, {
    ...{ account: "mine", tag: TAG, size, region: "ap-test-1", image, keys: [PUBLIC], fresh },
  });
  return { ...s, d, e, m: s.fake.machines.get(e.id!)! };
}
for (const [what, spoil] of [
  ["name", (m) => void Object.assign(m, { displayName: "my-own-server" })],
  ["tag", (m) => void Object.assign(m, { freeformTags: { heatpipe: "heatpipe-87654321" } })],
  ["other tags", (m) => void Object.assign(m, { freeformTags: { team: TAG } })],
] as [string, (m: Awaited<ReturnType<typeof recorded>>["m"]) => void][])
  test(`never deletes when the ${what} doesn't match`, async () => {
    const s = await recorded();
    expect(await lookAt(s.e, s.d)).toBe("on");
    spoil(s.m);
    expect(await removeMachine(s.e.name, s.d, { why: "idle" })).toBe("mismatch");
    expect(await removeMachine(s.e.name, s.d, { why: "sleep", trustRecentMatch: true })).toBe("unreachable");
    expect(deletes(s)).toEqual([]);
  });

test("is deleted, and forgotten once Oracle shows it as deleted", async () => {
  const s = await recorded();
  s.fake.next.goingTakes = 30_000;
  expect(await removeMachine(s.e.name, s.d, { why: "idle" })).toBe("gone");
  expect(s.d.db.machines()).toEqual([]);
  expect(s.m.lifecycleState).toBe("TERMINATED");
});

test("a key that is refused leaves the machine in the record", async () => {
  const s = await recorded();
  s.fake.next.deny = ["GET /instances"];
  expect(await removeMachine(s.e.name, s.d, { why: "idle" })).toBe("denied");
  s.fake.next.deny = undefined;
  s.fake.next.unknownKey = 1000;
  expect(await removeMachine(s.e.name, s.d, { why: "idle" })).toBe("denied");
  expect(s.d.db.machine(s.e.name)).not.toBeNull();
  expect(deletes(s)).toEqual([]);
});

test("an account that may have no machines of the newest kind is offered the next one", async () => {
  const s = start();
  s.fake.next.none = ["e5"];
  const offered = (await s.cloud.sizes()).filter((x) => x.isOffered).map((x) => x.slug);
  expect(offered).toEqual(["e4-4-8", "e4-8-16", "e4-12-24", "e4-16-32", "e4-24-48"]);
});
