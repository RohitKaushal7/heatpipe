import { afterAll, expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { openDb } from "../src/laptop/db.ts";
import { type FakeOracle, fakeOracle } from "./cloud/fake-oracle.ts";
import { sh, tempDir, tempRepo } from "./fixtures.ts";
import { terminal } from "./terminal.ts";

// heatpipe init for an account at Oracle, up to the first machine. With one: test/machine/oracle.test.ts.

const stops: (() => void)[] = [];
afterAll(() => {
  for (const stop of stops) stop();
});
async function start() {
  const fake = fakeOracle();
  const heard: string[] = [];
  const digitalOcean = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      heard.push(`${req.url} ${JSON.stringify([...req.headers])} ${await req.text()}`);
      return Response.json({ id: "Unauthorized", message: "Unable to authenticate you" }, { status: 401 });
    },
  });
  stops.push(fake.stop, () => void digitalOcean.stop(true));
  const [config, state] = [await tempDir({ "config.toml": "" }), await tempDir()];
  const dir = await tempRepo({ "notes.txt": "a\n" });
  sh(dir, "git", "remote", "add", "origin", "git@github.com:acme/shop.git");
  const env = {
    ...{ ...process.env, HEATPIPE_CONFIG: config, HEATPIPE_STATE: state, HEATPIPE_KEYCHAIN: "off" },
    ...{ HEATPIPE_SOCKETS: path.join(await tempDir(), "s"), HEATPIPE_WRANGLER: "/no/wrangler/in/tests" },
    ...{ HEATPIPE_OCI_API: fake.url, HEATPIPE_DO_API: digitalOcean.url.origin },
  };
  const init = (...args: string[]) => terminal(env, dir, ["init", ...args], { cols: 200, rows: 60 });
  type Terminal = ReturnType<typeof init>;
  /** Oracle takes the key from now on. */
  const let_in = (t: Terminal, to: FakeOracle = fake) => {
    const pem = t.seen().match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/)![0];
    to.keys.set(t.seen().match(/^FP=(\S+)/m)![1]!, pem.replaceAll("\r", ""));
  };
  const lines = (of: FakeOracle = fake) => {
    const { tenancy, user, compartment, subnet, region, ads } = of.key;
    return [
      `tenancy=${tenancy}`,
      `user=${user}`,
      `compartment=${compartment}`,
      `subnet=${subnet}`,
      `region=${region}`,
      `ads=${ads}`,
    ];
  };
  /** Chooses Oracle, and pastes. */
  async function paste(t: Terminal, more = "", to: FakeOracle = fake): Promise<void> {
    await t.answer("1, 2 or 3?", "2");
    await t.until("paste the lines from tenancy= on");
    let_in(t, to);
    t.type(`${lines(to).join("\r")}\r${more}`);
    await t.answer("Press Enter to check the key", "");
  }
  const stop = async (t: Terminal) => {
    t.type("\x03");
    await t.end();
  };
  const tokens = path.join(state, "tokens");
  const store = async (name: string, token: string) => {
    await mkdir(tokens, { recursive: true, mode: 0o700 });
    await writeFile(path.join(tokens, name), token, { mode: 0o600 });
  };
  return {
    ...{ fake, heard, init, let_in, lines, paste, stop, store, dir },
    config: () => Bun.file(path.join(config, "config.toml")).text(),
    db: () => openDb(state),
    tokens: () => readdir(tokens),
  };
}
const saved = {
  state: "ready" as const,
  madeAt: 0,
  bytes: 1e9,
  minDisk: 50,
  region: "x",
  holds: { bases: {}, setup: {} },
};

test.concurrent("the key for Oracle is never sent to DigitalOcean, though the next answer is DigitalOcean", async () => {
  const s = await start();
  const t = s.init();
  await s.paste(t);
  await t.until("the key works", 20_000);
  await s.stop(t);
  expect(await s.tokens()).toEqual(["acme"]);
  const again = s.init();
  await again.answer("1, 2 or 3?", "1");
  await again.until("Create a token at");
  expect(s.heard).toEqual([]);
  await s.stop(again);
}, 40_000);

test.concurrent("from DigitalOcean to Oracle under the same name, but not while something of the account's is still there", async () => {
  const s = await start();
  await s.store("acme", "dop_v1_from-before");
  s.db().setTeam("acme", { id: "a-team", name: "Acme" });
  s.db().addImage({ ...saved, name: "heatpipe-12345678-20270101-000000", account: "acme", id: "77" });
  const t = s.init();
  await t.answer("1, 2 or 3?", "2");
  await t.until("--account NAME");
  expect((await t.end()).code).not.toBe(0);
  expect(t.seen()).toContain("still has a saved image at DigitalOcean");
  expect(await s.tokens()).toEqual(["acme"]);

  s.db().dropImage("heatpipe-12345678-20270101-000000");
  const again = s.init();
  await s.paste(again);
  await again.until("the key works", 20_000);
  expect(s.heard).toEqual([]);
  await s.stop(again);
}, 40_000);

test.concurrent("the prompt that was copied along isn't the answer to the next question", async () => {
  const s = await start();
  const t = s.init();
  await s.paste(t, "\rme@cloudshell:~ (ap-test-1)$ ");
  await t.until("the key works", 20_000);
  await t.answer("Whose projects", "");
  await t.answer("How many CPUs?", "");
  await t.answer("Dollars per month", "");
  await t.until("Which command should run first?");
  expect(await s.config()).toContain('owners = ["acme"]');
  await s.stop(t);
}, 40_000);

test.concurrent("set up again in a new compartment, once nothing is left in the old one", async () => {
  const s = await start();
  await s.store("acme", s.fake.token);
  s.db().setTeam("acme", { id: "ocid1.compartment.oc1..of-before", name: "Oracle Cloud" });
  const t = s.init();
  await t.answer("1, 2 or 3?", "2");
  await t.until('the key of "acme" works');
  await s.stop(t);
  s.db().setTeam("acme", { id: "ocid1.compartment.oc1..of-before", name: "Oracle Cloud" });
  s.db().addImage({ ...saved, name: "heatpipe-12345678-20270101-000000", account: "acme", id: "x" });
  const again = s.init();
  await again.answer("1, 2 or 3?", "2");
  await again.until("another compartment");
  await s.stop(again);
}, 40_000);

test.concurrent("an answer that isn't one of the three is asked for again, and another name than the project's is said", async () => {
  const s = await start();
  const t = s.init();
  await t.answer("1, 2 or 3?", "oracle");
  await t.until(/1, 2 or 3\?[\s\S]*1, 2 or 3\?/);
  await s.paste(t);
  await t.until("the key works", 20_000);
  await t.answer("Whose projects", "");
  await t.answer("How many CPUs?", "");
  await t.answer("Dollars per month", "");
  await t.until("Which command should run first?");
  await s.stop(t);
  const other = s.init("--account", "other");
  expect((await other.end()).code).not.toBe(0);
  expect(other.seen()).toContain('already uses the account "acme"');
}, 40_000);

test.concurrent("a key that may not see the limits yet is waited for, so that no size is offered that can't be had", async () => {
  const s = await start();
  s.fake.next.deny = ["GET /services/compute"];
  const t = s.init();
  await s.paste(t);
  await t.until("waiting until Oracle knows the key");
  s.fake.next.deny = undefined;
  await t.until("the key works", 20_000);
  await s.stop(t);
}, 40_000);
