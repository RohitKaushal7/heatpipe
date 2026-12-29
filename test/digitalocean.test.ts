import { afterAll, expect, test } from "bun:test";
import { CloudRefused, CloudUnreachable } from "../src/laptop/cloud.ts";
import { digitalOcean } from "../src/laptop/digitalocean.ts";
import { type FakeCloud, fakeCloud } from "./cloud/fake.ts";

const fakes: FakeCloud[] = [];
const start = () => {
  const fake = fakeCloud();
  fakes.push(fake);
  return { fake, cloud: digitalOcean(fake.token, { api: fake.url, pause: 1 }) };
};
afterAll(() => {
  for (const f of fakes) f.stop();
});
const WANT = {
  name: "heatpipe-abcdef",
  tags: ["heatpipe", "heatpipe-12345678"],
  size: "c-16",
  region: "blr1",
  image: "ubuntu-24-04-x64",
  keys: ["7"],
  userData: "#cloud-config\n{}",
};

test("the account, sizes with prices, and regions that are open", async () => {
  const { cloud } = start();
  expect(await cloud.account()).toEqual({ id: expect.any(String), team: "Acme", machines: 25 });
  expect((await cloud.sizes()).find((s) => s.slug === "c-16")).toEqual({
    slug: "c-16",
    cpus: 16,
    memory: 32768,
    disk: 200,
    price: 0.5,
    regions: ["blr1", "fra1"],
    isOffered: true,
  });
  expect((await cloud.sizes()).find((s) => s.slug === "s-1vcpu-1gb")!.isOffered).toBe(false);
  expect((await cloud.regions()).map((r) => r.slug)).toEqual(["blr1", "fra1"]);
});

test("a machine is made, seen, switched off, saved and deleted", async () => {
  const { cloud, fake } = start();
  const id = await cloud.create(WANT);
  expect(await cloud.get(id)).toMatchObject({
    id,
    name: WANT.name,
    tags: WANT.tags,
    status: "active",
    address: "192.0.2.77",
    size: "c-16",
    region: "blr1",
  });
  expect((await cloud.list("heatpipe-12345678")).map((m) => m.id)).toEqual([id]);
  expect(await cloud.list("heatpipe-other000")).toEqual([]);
  await cloud.off(id);
  expect((await cloud.get(id))!.status).toBe("off");
  await cloud.save(id, "heatpipe-12345678-20270115-120000");
  const [image] = await cloud.images();
  expect(image).toMatchObject({ name: "heatpipe-12345678-20270115-120000", bytes: 5e9, minDisk: 200, ready: true });
  await cloud.remove(id);
  expect(await cloud.get(id)).toBeNull();
  await cloud.remove(id); // (already gone is as good as deleted)
  await cloud.removeImage(image!.id);
  expect(await cloud.images()).toEqual([]);
  expect(JSON.parse(fake.bodies.find((b) => b.includes("user_data"))!)).toMatchObject({
    ssh_keys: [7],
    with_droplet_agent: false,
    image: "ubuntu-24-04-x64",
  });
});

test("an image is started by its number", async () => {
  const { cloud, fake } = start();
  await cloud.create({ ...WANT, image: "123456" });
  expect(JSON.parse(fake.bodies.at(-1)!).image).toBe(123456);
});

test("a key that is there already is found again", async () => {
  const { cloud } = start();
  const id = await cloud.addKey("heatpipe", "ssh-ed25519 AAAA heatpipe");
  expect(await cloud.addKey("heatpipe", "ssh-ed25519 AAAA heatpipe")).toBe(id);
});

test("250 machines in the account: the list is read to its last page", async () => {
  const { cloud, fake } = start();
  for (let i = 0; i < 250; i++) fake.plant({ name: `m-${i}`, tags: ["t"] });
  expect((await cloud.list("t")).length).toBe(250);
});

test("a refusal is told in the cloud's words", async () => {
  const { cloud, fake } = start();
  const message = "This size is currently restricted, please send an additional payment to unlock.";
  fake.next.refuse = { path: "POST /v2/droplets", status: 422, message };
  const e = await cloud.create(WANT).catch((e) => e);
  expect(e).toBeInstanceOf(CloudRefused);
  expect(e.status).toBe(422);
  expect(e.message).toContain(message);
});

for (const portal of ["ok", "missing", "away"] as const)
  test(`a login page instead of the cloud (${portal}) is unreachable, not "gone"`, async () => {
    const { cloud, fake } = start();
    const id = await cloud.create(WANT);
    fake.next.portal = portal;
    const asks = [
      () => cloud.get(id),
      () => cloud.list("heatpipe"),
      () => cloud.remove(id),
      () => cloud.images(),
      () => cloud.create(WANT),
    ];
    for (const ask of asks) expect(await ask().catch((e) => e)).toBeInstanceOf(CloudUnreachable);
    expect(fake.machines.size).toBe(1);
    expect(fake.visits).toEqual([]); // (the token goes nowhere else)
  });

test("a 404 that isn't the cloud's own isn't \"gone\"", async () => {
  const { cloud, fake } = start();
  const id = await cloud.create(WANT);
  fake.next.portal = "json";
  expect(await cloud.get(id).catch((e) => e)).toBeInstanceOf(Error);
});

test("a cloud that is briefly unwell is asked again, but a machine is only ever asked for once", async () => {
  const { cloud, fake } = start();
  fake.next.busy = 3;
  expect((await cloud.account()).team).toBe("Acme");
  fake.next.busy = 1;
  fake.calls.length = 0;
  expect(await cloud.create(WANT).catch((e) => e)).toBeInstanceOf(CloudUnreachable);
  expect(fake.calls).toEqual(["POST /v2/droplets"]);
  fake.next.busy = 99;
  expect(await cloud.account().catch((e) => e)).toBeInstanceOf(CloudUnreachable);
});

test("nobody there at all is unreachable", async () => {
  const cloud = digitalOcean("x", { api: "http://127.0.0.1:1", pause: 1 });
  expect(await cloud.account().catch((e) => e)).toBeInstanceOf(CloudUnreachable);
});

test("the token is in no error", async () => {
  const { cloud, fake } = start();
  const errors: Error[] = [];
  const collect = (p: Promise<unknown>) => p.catch((e) => void errors.push(e));
  fake.next.refuse = { path: "GET", status: 403, message: `no access for ${fake.token}` };
  await collect(cloud.account());
  fake.next.refuse = undefined;
  fake.next.portal = "ok";
  await collect(cloud.account());
  await collect(digitalOcean(fake.token, { api: "http://127.0.0.1:1", pause: 1 }).account());
  await collect(digitalOcean("dop_v1_wrong", { api: fake.url, pause: 1 }).account());
  expect(errors.length).toBe(4);
  for (const e of errors) {
    const all = `${e.message} ${e.stack} ${JSON.stringify(e)} ${Bun.inspect(e)}`;
    expect(all).not.toContain(fake.token);
    expect(all).not.toContain("dop_v1_wrong");
  }
});

test("what a token may not do is found out without changing anything, deletion first", async () => {
  const fake = fakeCloud();
  const cloud = digitalOcean(fake.token, { api: fake.url, pause: 1 });
  fake.plant({ name: "someone-elses" });
  expect(await cloud.missing()).toEqual([]);
  fake.next.forbid = ["GET /v2/account/keys", "DELETE /v2/droplets", "POST /v2/tags"];
  expect(await cloud.missing()).toEqual(["droplet:delete", "tag:create", "ssh_key:read"]);
  expect([fake.machines.size, fake.images.size]).toEqual([1, 0]);
  fake.next.forbid = undefined;
  fake.next.refuse = { path: "DELETE", status: 429, message: "too many requests" };
  await expect(cloud.missing()).rejects.toThrow("too many"); // (that says nothing about what it may)
  fake.next.refuse = undefined;
  const wrong = digitalOcean("nonsense", { api: fake.url, pause: 1 });
  await expect(wrong.missing()).rejects.toThrow("heatpipe init");
  fake.stop();
});
