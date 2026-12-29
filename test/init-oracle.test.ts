import { afterAll, expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { openDb } from "../src/laptop/db.ts";
import { lasts } from "../src/setup/account.ts";
import { type FakeOracle, fakeOracle } from "./cloud/fake-oracle.ts";
import { desktop } from "./desktop.ts";
import { sh, tempDir, tempRepo } from "./fixtures.ts";
import { DOWN, terminal } from "./terminal.ts";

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
  const desk = await desktop();
  const env = {
    ...{ ...process.env, HEATPIPE_CONFIG: config, HEATPIPE_STATE: state, HEATPIPE_KEYCHAIN: "off" },
    ...{ HEATPIPE_SOCKETS: path.join(await tempDir(), "s"), HEATPIPE_WRANGLER: "/no/wrangler/in/tests" },
    ...{ ...desk.env, HEATPIPE_OCI_API: fake.url, HEATPIPE_DO_API: digitalOcean.url.origin },
  };
  const init = (...args: string[]) => terminal(env, dir, ["init", ...args], { cols: 200, rows: 60 });
  type Terminal = ReturnType<typeof init>;
  /** Oracle takes the key from now on. */
  const letIn = async (to: FakeOracle = fake) => {
    const script = (await desk.has("clipboard"))!;
    const pem = script.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/)![0];
    to.keys.set(script.match(/^FP=(\S+)/m)![1]!, pem);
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
    await t.answer("Where should your commands run?", DOWN);
    await t.until("Copy the six lines");
    await letIn(to);
    t.type(`${lines(to).join("\r")}\r${more}`);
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
    ...{ fake, heard, init, letIn, lines, paste, stop, store, dir, desk },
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
  await t.until("the key is in", 20_000);
  await s.stop(t);
  expect(await s.tokens()).toEqual(["acme"]);
  const again = s.init();
  await again.answer("Where should your commands run?", "");
  await again.until("Let heatpipe into your DigitalOcean account");
  expect(s.heard).toEqual([]);
  await s.stop(again);
}, 40_000);

test.concurrent("from DigitalOcean to Oracle under the same name, but not while something of the account's is still there", async () => {
  const s = await start();
  await s.store("acme", "dop_v1_from-before");
  s.db().setTeam("acme", { id: "a-team", name: "Acme" });
  s.db().addImage({ ...saved, name: "heatpipe-12345678-20270101-000000", account: "acme", id: "77" });
  const t = s.init();
  await t.answer("Where should your commands run?", DOWN);
  await t.until("--account NAME");
  expect((await t.end()).code).not.toBe(0);
  expect(t.seen()).toContain("still has a saved image at DigitalOcean");
  expect(await s.tokens()).toEqual(["acme"]);

  s.db().dropImage("heatpipe-12345678-20270101-000000");
  const again = s.init();
  await s.paste(again);
  await again.until("the key is in", 20_000);
  expect(s.heard).toEqual([]);
  await s.stop(again);
}, 40_000);

test.concurrent("the prompt that was copied along isn't the answer to the next question", async () => {
  const s = await start();
  const t = s.init();
  await s.paste(t, "\rme@cloudshell:~ (ap-test-1)$ ");
  await t.until("the key is in", 20_000);
  await t.answer("Whose projects may run there?", "");
  await t.answer("How big should the machine be?", "");
  await t.answer("How much may it cost a month?", "");
  await t.until("Which command should run first");
  expect(await s.config()).toContain('owners = ["acme"]');
  await s.stop(t);
}, 40_000);

test.concurrent("set up again in a new compartment, once nothing is left in the old one", async () => {
  const s = await start();
  await s.store("acme", s.fake.token);
  s.db().setTeam("acme", { id: "ocid1.compartment.oc1..of-before", name: "Oracle Cloud" });
  const t = s.init();
  await t.answer("Where should your commands run?", DOWN);
  await t.until("its key works");
  await s.stop(t);
  s.db().setTeam("acme", { id: "ocid1.compartment.oc1..of-before", name: "Oracle Cloud" });
  s.db().addImage({ ...saved, name: "heatpipe-12345678-20270101-000000", account: "acme", id: "x" });
  const again = s.init();
  await again.answer("Where should your commands run?", DOWN);
  await again.until("another compartment");
  await s.stop(again);
}, 40_000);

test.concurrent("with an account set up, another name than the project's is said", async () => {
  const s = await start();
  const t = s.init();
  await s.paste(t);
  await t.until("the key is in", 20_000);
  await t.answer("Whose projects may run there?", "");
  await t.answer("How big should the machine be?", "");
  await t.answer("How much may it cost a month?", "");
  await t.until("Which command should run first");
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
  await t.until("Oracle can take a few minutes to accept a new one");
  await Bun.sleep(1500);
  expect(t.text()).not.toContain("the key is in");
  s.fake.next.deny = undefined;
  await t.until("the key is in", 20_000);
  await s.stop(t);
}, 40_000);

test.concurrent("the script is on the clipboard, and what it does is said before anybody pastes it", async () => {
  const s = await start();
  const t = s.init();
  await t.answer("Where should your commands run?", DOWN);
  await t.until("Copy the six lines");
  const screen = await t.screen();
  for (const text of ["a compartment", "a user", "a rule", "a network"]) expect(screen).toContain(text);
  expect(screen).toContain("It starts no machine, costs nothing, and leaves everything you already have alone.");
  const script = (await s.desk.has("clipboard"))!;
  expect(script).toStartWith("bash <<'HEATPIPE'\n");
  expect(script).not.toContain("PRIVATE");
  expect(t.seen()).not.toContain("BEGIN PUBLIC KEY");
  t.type("o");
  for (let i = 0; i < 100 && !(await s.desk.has("browser")); i++) await Bun.sleep(20);
  expect(await s.desk.has("browser")).toBe("https://cloud.oracle.com/?cloudshell=true\n");
  t.type("s");
  for (let i = 0; i < 100 && !(await s.desk.has("pager")); i++) await Bun.sleep(20);
  expect(await s.desk.has("pager")).toBe(script);

  // It comes in two parts, of which one is cut off, and what is missing can be seen.
  await Bun.sleep(300);
  const [tenancy, user, ...rest] = s.lines();
  t.type(`${tenancy}\r${user!.slice(0, -9)}\r`);
  await t.until("✓ tenancy   ✗ user   · compartment");
  await s.letIn();
  t.type(`${[user, ...rest].join("\r")}\r`);
  await t.until("the key is in", 20_000);
  await s.stop(t);
}, 40_000);

test.concurrent("the limit says how long it lasts, by the hour and by the day, and a wrong one is asked again", async () => {
  const s = await start();
  const t = s.init();
  await s.paste(t);
  await t.answer("Whose projects may run there?", "somebody", 20_000);
  await t.until("acme/shop belongs to acme, so acme has to be one of them.");
  t.type("\x15acme somebody\r");
  await t.answer("How big should the machine be?", "");
  await t.until("pays for 164 hours, about 5.5 a day");
  t.type("0\r");
  await t.until("Enter a number from 1");
  t.type("\x7f10\r");
  await t.until("$10 a month   32 hours, about 1.1 a day");
  await t.until("Which command should run first");
  expect(await s.config()).toContain('owners = ["acme", "somebody"]');
  expect(await s.config()).toContain("monthly_limit = 10");
  // Its settings can be changed without leaving.
  t.type("\x05");
  for (let i = 0; i < 100 && !(await s.desk.has("editor")); i++) await Bun.sleep(20);
  const file = (await s.desk.has("editor"))!.trim();
  expect(path.basename(file)).toBe("shop.toml");
  expect(await Bun.file(file).text()).toEndWith("# edited\n");
  await s.stop(t);
}, 40_000);

test.concurrent("Ctrl+C while the key is checked says so, and leaves the terminal as it was", async () => {
  const s = await start();
  s.fake.next.deny = ["GET /services/compute"];
  const t = s.init();
  await s.paste(t);
  await t.until("Checking the key");
  await Bun.sleep(300);
  t.type("\x03");
  expect(await t.end()).toEqual({ code: 130, sameTerminal: true });
  expect(t.text()).toContain("Stopped. Run heatpipe init again to continue from here.");
  expect(t.seen().lastIndexOf("\x1b[?25h")).toBeGreaterThan(t.seen().lastIndexOf("\x1b[?25l"));
}, 40_000);

test("how long a limit lasts, in hours a day", () => {
  expect(lasts(50, 0.304)).toBe("164 hours, about 5.5 a day");
  expect(lasts(5, 0.5)).toBe("10 hours, about 20 minutes a day");
  expect(lasts(500, 0.304)).toBe("1,644 hours, which is all month, day and night");
});
