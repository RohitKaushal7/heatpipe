import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DropletHost } from "../cloud/fake.ts";
import { type FakeOracle, fakeOracle } from "../cloud/fake-oracle.ts";
import { terminal } from "../terminal.ts";
import { dockerDroplets, UBUNTU_READY } from "./droplets.ts";
import { closeLaptops, laptop, repo } from "./laptop.ts";

let host: DropletHost;
const fakes: FakeOracle[] = [];
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  await closeLaptops();
  for (const f of fakes) f.stop();
  await host?.removeAll();
});

/** A laptop whose account is at a stand-in for Oracle, with containers as its machines. */
async function atOracle(config: string, times: Record<string, number> = {}) {
  const fake = fakeOracle({ host, plain: UBUNTU_READY });
  fakes.push(fake);
  const l = await laptop({ config, times: { here: 200, ...times }, env: { HEATPIPE_OCI_API: fake.url } });
  const up = () =>
    [...fake.machines.values()].filter((m) => m.lifecycleState !== "TERMINATED").map((m) => m.displayName);
  const until = async (what: () => boolean, ms = 40_000) => {
    for (const end = Date.now() + ms; Date.now() < end && !what(); ) await Bun.sleep(100);
    if (!what()) throw new Error(`never came:\n${await Bun.file(path.join(l.state, "daemon.log")).text()}`);
  };
  const tokens = () => readdir(path.join(l.state, "tokens")).catch(() => []);
  return { fake, l, up, until, tokens };
}

test.concurrent("heatpipe init: a block to paste into Oracle's terminal, its answer, and a first command that ran", async () => {
  const s = await atOracle("");
  const dir = await repo({ "notes.txt": "a\n" }, "shop");
  const begin = () => terminal(s.l.env, dir, ["init"], { cols: 200, rows: 60 });
  const first = begin();
  await first.answer("1, 2 or 3?", "2");
  await first.until("paste the lines from tenancy= on");
  const keyOf = (t: typeof first) => ({
    fingerprint: t.seen().match(/^FP=(\S+)/m)![1]!,
    public: t
      .seen()
      .match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/)![0]
      .replaceAll("\r", ""),
  });
  const key = keyOf(first);
  expect(first.seen()).not.toContain("PRIVATE");
  first.type("\x03");
  expect(await first.end()).toEqual({ code: 130, sameTerminal: true });
  expect(await s.tokens()).toEqual(["acme-pending"]);

  const t = begin();
  await t.answer("1, 2 or 3?", "2");
  await t.until("paste the lines from tenancy= on");
  expect(keyOf(t)).toEqual(key); // (the one that may have been pasted already)
  // Oracle knows it now, but at first not all of its servers do.
  s.fake.keys.set(key.fingerprint, key.public);
  s.fake.next.unknownKey = 20;
  const { tenancy, user, compartment, subnet, region, ads } = s.fake.key;
  t.type(`tenancy=${tenancy}\ruser=${user}\rcompartment=${compartment}\r\r`);
  await t.until("Something is still missing: subnet, region, ads");
  t.type(`subnet=${subnet}\rregion=${region}\rads=${ads.join(",")}\r`);
  await t.answer("Press Enter to check the key", "");
  await t.until("waiting until Oracle knows the key");
  await t.until("the key works", 30_000);
  await t.answer("Whose projects", "");
  await t.answer("How many CPUs?", "8");
  await t.answer("Dollars per month", "20");
  await t.answer("Which command should run first?", "cat notes.txt");
  expect((await t.end()).code).toBe(0);
  const seen = t.seen();
  expect(seen).toContain("8 CPUs, 16 GB, $0.15 an hour");
  expect(seen).toContain("stops itself");
  expect(seen).not.toMatch(/Cloudflare|DigitalOcean account/);
  expect(await Bun.file(`${s.l.configDir}/config.toml`).text()).toContain(
    '[accounts.acme]\ncloud = "oracle"\nowners = ["acme"]\nregion = "ap-test-1"\nsize = "e5-8-16"\ndisk = 50',
  );
  expect(await s.tokens()).toEqual(["acme"]);
  expect(s.up().length).toBe(1);
  expect(s.fake.named(s.up()[0]!)!.shapeConfig).toEqual({ ocpus: 4, memoryInGBs: 16 });

  const again = begin();
  await again.until('the key of "acme" works');
  await again.answer("Which command should run first?", "cat notes.txt");
  expect((await again.end()).code).toBe(0);
}, 120_000);

test.concurrent("a machine at Oracle: a run, saved when idle, and the next one starts from the kept disk", async () => {
  const config =
    '[accounts.mine]\ncloud = "oracle"\nregion = "ap-test-1"\nsize = "e5-16-32"\nowners = ["acme"]\nidle_minutes = 2\n';
  const s = await atOracle(config, { minute: 1000 });
  await mkdir(path.join(s.l.state, "tokens"), { mode: 0o700 });
  await writeFile(path.join(s.l.state, "tokens", "mine"), s.fake.token, { mode: 0o600 });
  const dir = await repo({ "notes.txt": "a\n" });
  const run = (...command: string[]) => s.l.heatpipe(dir, ["run", "--", ...command]);
  expect(await run("cat", "notes.txt")).toMatchObject({ code: 0, stdout: "a\n" });
  const [first] = s.up();
  expect(await host.sh(first!, "sh /usr/local/lib/heatpipe/off.sh ours; echo $?; cat /run/heatpipe/cloud")).toBe(
    "0\noracle",
  );
  await s.until(() => s.up().length === 0);
  expect(s.fake.calls.filter((c) => c.includes("action=SOFTSTOP")).length).toBe(1);
  const [image] = s.l.db().images();
  expect(image!.state).toBe("ready");
  expect(s.fake.disks()).toEqual([image!.name]);

  expect(await run("cat", "notes.txt")).toMatchObject({ code: 0, stdout: "a\n" });
  const [second] = s.up();
  expect(second).not.toBe(first);
  expect(s.l.db().machine(second!)!.from).toBe("image");
  expect((await s.l.heatpipe(dir, ["down"])).code).toBe(0);
  await s.until(() => s.up().length === 0);
  expect(s.fake.disks()).toEqual([image!.name]);
}, 120_000);
