import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import type { DropletHost } from "../cloud/fake.ts";
import { write } from "../fixtures.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets, UBUNTU_READY } from "./droplets.ts";

// Who builds a project's first base on a machine, and how long a command waits for it.

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  await closeCloudy();
  await host?.removeAll();
});
const until = async (what: () => boolean | Promise<boolean>, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await what()) return true;
  return false;
};
async function start(install: string) {
  const s = await cloudy(host, { saves: false, times: { here: 300 }, env: SAME });
  await write(s.l.configDir, {
    "projects/app.toml": `repo = "github.com/acme/app"\n[base]\ninstall = '''${install}; mkdir -p node_modules; date +%s%N > node_modules/stamp'''\npackages = ["node_modules"]\n`,
  });
  return s;
}
const bases = (s: Cloudy) =>
  host.sh(s.names()[0]!, "ls /var/lib/heatpipe/projects/*/bases 2>/dev/null | grep -cE '^[0-9a-f]+\\.json$' || true");
/** impatient.ts is another program than heatpipe, and is to be taken for the same. */
const SAME = { HEATPIPE_VERSION: "same" };
async function impatient(s: Cloudy, patience: number) {
  if (!s.l.daemon()) await s.l.heatpipe(s.dir, ["status"]); // (which starts the daemon)
  const file = path.join(import.meta.dir, "impatient.ts");
  const proc = Bun.spawn([process.execPath, file, `${patience}`], {
    ...{ cwd: s.dir, env: s.l.env as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  });
  return JSON.parse(await new Response(proc.stdout).text()) as { got: string; ms: number; lines: string[] };
}
/** As if a machine had been saved: the next one starts from that. */
function pretendImage(s: Cloudy) {
  const image = { name: UBUNTU_READY, region: "blr1", bytes: 1e9, minDisk: 25 };
  s.fake.images.set(UBUNTU_READY, { ...image, id: 77, readyAt: 0 });
  s.l.db().addImage({
    ...{ ...image, account: "work", id: "77", state: "ready", madeAt: Date.now() },
    ...{ holds: { bases: {}, setup: {} } },
  });
}

test.concurrent("two commands at once on a machine without a base: both hear of it, and run on the same one", async () => {
  const s = await start("sleep 1");
  const run = () => s.l.heatpipe(s.dir, ["run", "--", "cat", "node_modules/stamp"]);
  const [a, b] = await Promise.all([run(), run()]);
  expect([a.code, b.code, a.stdout]).toEqual([0, 0, b.stdout]);
  expect(a.stdout).toMatch(/^\d+\n$/);
  for (const r of [a, b])
    expect(r.stderr).toMatch(/preparing packages and caches for main at \w+\. This happens once[\s\S]*are ready/);
  expect(await bases(s)).toBe("1");
}, 60_000);

test.concurrent("a command that is killed while a base is built doesn't stop the build", async () => {
  const s = await start("sleep 2");
  const r = await s.l.start(s.dir, "true");
  await r.until("preparing packages", "err");
  await Bun.sleep(500);
  r.proc.kill("SIGKILL");
  expect(await until(async () => (await bases(s)) === "1")).toBe(true);
}, 60_000);

test.concurrent("a base that can't be built is no reason to wait, and the command runs without one", async () => {
  const s = await start("echo the registry is down; exit 3");
  const r = await s.l.heatpipe(s.dir, ["run", "--", "echo", "ran"]);
  // (its own install fails in the same way: what matters is that it was tried)
  expect(r.stderr).toContain("so this runs without prepared packages and caches");
  const now = await impatient(s, 0);
  expect([now.got, now.lines]).toEqual(["a machine, without a base", []]);
}, 60_000);

test.concurrent("without patience: nothing is waited for, and the machine and the base come all the same", async () => {
  const s = await start("sleep 1");
  pretendImage(s);
  const first = await impatient(s, 0);
  expect(first).toMatchObject({ got: "later", lines: [] });
  expect(first.ms).toBeLessThan(1500);
  expect(await until(() => s.l.db().machines()[0]?.state === "up")).toBe(true);
  expect((await impatient(s, 0)).got).toBe("later"); // (the base isn't there yet)
  expect(await until(async () => (await bases(s)) === "1")).toBe(true);
  expect(await until(async () => (await impatient(s, 0)).got === "a machine, with a base", 5000)).toBe(true);
  expect(s.names().length).toBe(1);
}, 60_000);

test.concurrent("with patience: a machine from an image is waited for, one that takes minutes or lacks the base isn't", async () => {
  const [quick, plain] = await Promise.all([start("true"), start("sleep 3")]);
  await write(quick.l.configDir, { "projects/app.toml": 'repo = "github.com/acme/app"\n' });
  pretendImage(quick);
  const [a, b] = await Promise.all([impatient(quick, 40_000), impatient(plain, 40_000)]);
  expect([a.got, a.lines]).toEqual(["a machine, without a base", ["starting a machine, which takes about a minute"]]);
  expect([b.got, b.ms < 2500]).toEqual(["later", true]);
  expect(await until(() => plain.l.db().machines()[0]?.state === "up")).toBe(true);
  const c = await impatient(plain, 40_000);
  expect([c.got, c.ms < 2500]).toEqual(["later", true]);
  expect(await until(async () => (await bases(plain)) === "1")).toBe(true);
}, 60_000);

test.concurrent("the month's limit is said at once, however patient", async () => {
  const s = await cloudy(host, { more: "monthly_limit = 1\n", env: SAME });
  const long = {
    name: "heatpipe-aaaaaa",
    account: "work",
    tag: "t",
    id: "1",
    address: null,
    hostKey: "",
    size: "c-16",
  };
  const at = Date.now() - 300_000;
  s.l.db().addMachine({
    ...{ ...long, price: 1000, region: "blr1", madeAt: at, state: "maybe", heard: null, savingAt: null, image: null },
    ...{ matchedAt: null, refused: null },
  });
  for (const patience of [0, 40_000]) expect((await impatient(s, patience)).got).toContain("limit");
}, 30_000);
