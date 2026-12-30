import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { addAllowed } from "../../src/laptop/config.ts";
import { write } from "../fixtures.ts";
import { terminal } from "../terminal.ts";
import { desk } from "./box.ts";
import { closeLaptops, type Laptop, laptop, repo } from "./laptop.ts";

// heatpipe init and heatpipe remove for a machine of one's own, as a person types them.

let d: Awaited<ReturnType<typeof desk>>;
let l: Laptop;
let dir: string;
let before: string[];
const CLOUD = `waiting_costs = 0.1

# Work goes here.
[accounts.work]
cloud = "digitalocean"
region = "blr1"
size = "c-16"
owners = ["acme", "somebody"]
`;
beforeAll(async () => {
  d = await desk("init");
  before = await d.listing();
  l = await laptop({ config: CLOUD, env: d.env, times: { here: 300 } });
  dir = await repo({ "notes.txt": "a\n" }, "shop");
}, 300_000);
afterAll(closeLaptops);
const config = () => Bun.file(path.join(l.configDir, "config.toml")).text();

test("a machine that can't be used is said to be, with the reason, and nothing is written", async () => {
  const t = terminal(l.env, dir, ["init", "--host", "blink"]);
  await t.until(/blink can't be reached: ssh: connect to host blink port 22: No route\s+(│\s+)?to host/);
  t.type("-oProxyCommand=id\r");
  await t.until("isn't a valid machine name");
  t.type("\x03");
  await t.end();
  expect(await config()).toBe(CLOUD);
  expect(await d.exists()).toBe(false);
}, 60_000);

test("without a person at a terminal nothing is put on a machine", async () => {
  const r = await l.heatpipe(dir, ["init", "--host", "desk"]);
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("only a person can")]);
  expect(await d.exists()).toBe(false);
}, 60_000);

test("from its name to a first command that ran there, before the cloud there was", async () => {
  const t = terminal(l.env, dir, ["init", "--host", "desk"]);
  await t.until(/Runs on {3}desk\s.*, \d+ CPUs, \d+ GB, Docker \d+/s);
  await t.answer("How much memory may heatpipe use on desk?", "1");
  await t.answer("How many of its CPUs?", "1");
  await t.answer("Whose projects may run there?", "");
  await t.answer("Which command should run first", "cat notes.txt; nproc", 90_000);
  expect((await t.end()).code).toBe(0);
  const seen = t.text();
  for (const text of ["doesn't open any ports", "✓ container", "✓ setup", "a\r\n1\r\n", "It ran on the machine"])
    expect(seen).toContain(text);
  const [before, block, after] = /^([\s\S]*)(\[accounts\.desk\]\n[\s\S]*?\n\n)([\s\S]*)$/
    .exec(await config())!
    .slice(1);
  expect(`${before}${after}`).toBe(CLOUD);
  expect(after).toStartWith("# Work goes here.\n[accounts.work]");
  expect(Bun.TOML.parse(block!)).toEqual({
    accounts: { desk: { host: "desk", owners: ["acme"], folders: [], memory: 1, cpus: 1 } },
  });
  expect(await l.heatpipe(dir, ["run", "--", "cat", "notes.txt"])).toMatchObject({
    code: 0,
    stdout: "a\n",
    stderr: "",
  });
}, 180_000);

test("a second time it only asks about the project", async () => {
  const t = terminal(l.env, dir, ["init"]);
  await t.answer("Which command should run first", "true");
  expect((await t.end()).code).toBe(0);
  expect(t.text()).not.toMatch(/How much memory|Whose|Let heatpipe into/);
}, 90_000);

test("another laptop is offered the limits there are, and shares the container", async () => {
  const other = await laptop({ config: "", env: d.env, times: { here: 300 } });
  const id = await d.inspect("{{.Id}} {{.HostConfig.Memory}} {{.HostConfig.CpusetCpus}}");
  const t = terminal(other.env, dir, ["init", "--host", "desk"]);
  await t.until(/already installed there for\s+(│\s+)?another laptop/);
  await t.answer("How much memory may heatpipe use on desk?", "");
  await t.answer("How many of its CPUs?", "");
  await t.answer("Whose projects may run there?", "");
  await t.answer("Which command should run first", "cat notes.txt", 60_000);
  expect((await t.end()).code).toBe(0);
  expect(t.text()).not.toMatch(/[✓⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] container/);
  expect(await d.inspect("{{.Id}} {{.HostConfig.Memory}} {{.HostConfig.CpusetCpus}}")).toBe(id);
  // The first one is told before it takes it from both.
  const no = terminal(l.env, dir, ["remove", "desk"]);
  await no.answer(/2 laptops have used it[\s\S]*Remove it\? \[y\/N\]/, "n");
  expect((await no.end()).code).toBe(1);
}, 120_000);

test("a project that was given to a cloud by name isn't tried out there: init says how it gets here", async () => {
  const other = await laptop({ config: CLOUD, env: d.env, times: { here: 300 } });
  await addAllowed(other.configDir, { repo: "github.com/acme/shop", account: "work" });
  const t = terminal(other.env, dir, ["init", "--host", "desk"]);
  await t.answer("How much memory may heatpipe use on desk?", "");
  await t.answer("How many of its CPUs?", "");
  await t.answer("Whose projects may run there?", "");
  await t.until(/uses "work" first\.\s+To run it only on desk:\s+heatpipe allow desk/, 60_000);
  expect((await t.end()).code).toBe(125);
  expect(t.text()).not.toContain("Which command should run first");
  // Another name for it in the configuration doesn't make heatpipe forget what it has where.
  const file = path.join(other.configDir, "config.toml");
  await write(other.configDir, {
    "config.toml": (await Bun.file(file).text()).replace('host = "desk"', 'host = "blink"'),
  });
  const r = await other.heatpipe(dir, ["remove", "desk", "--force"]);
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining('set host = "desk" again')]);
  expect(other.db().box("desk")?.host).toBe("desk");
  expect(await d.exists()).toBe(true);
}, 90_000);

test("heatpipe down leaves it alone, and says what would take heatpipe off it", async () => {
  const r = await l.heatpipe(dir, ["down", "desk"]);
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("heatpipe remove desk")]);
  expect(await d.inspect("{{.State.Running}}")).toBe("true");
}, 30_000);

test("removing it takes a person or a plain word, and never a machine in a cloud", async () => {
  const agent = await l.heatpipe(dir, ["remove", "desk"]);
  expect([agent.code, agent.stderr]).toEqual([125, expect.stringContaining("--force")]);
  const cloud = await l.heatpipe(dir, ["remove", "work", "--force"]);
  expect([cloud.code, cloud.stderr]).toEqual([125, expect.stringContaining("heatpipe down")]);
  const no = terminal(l.env, dir, ["remove", "desk"]);
  await no.answer("Remove it? [y/N]", "");
  expect((await no.end()).code).toBe(1);
  expect(await d.exists()).toBe(true);

  const busy = await l.start(dir, "echo up; sleep 20");
  await busy.until("up");
  const refused = terminal(l.env, dir, ["remove", "desk"]);
  await refused.answer(/It is running "sh -c .*Remove it\? \[y\/N\]/s, "n");
  expect((await refused.end()).code).toBe(1);
  busy.proc.kill("SIGINT");
  await busy.end();

  const t = terminal(l.env, dir, ["remove", "desk"]);
  await t.answer("Remove it? [y/N]", "y");
  expect((await t.end()).code).toBe(0);
  expect(t.seen()).toContain("[accounts.desk]");
  expect(await d.exists()).toBe(false);
  const again = await l.heatpipe(dir, ["remove", "desk", "--force"]);
  expect([again.code, again.stderr]).toEqual([125, expect.stringContaining("no record of a container on desk")]);
}, 120_000);

test("one that was broken off in the middle can be gone on with, or taken away", async () => {
  const other = await laptop({ config: "", env: d.env, times: { here: 300 } });
  const t = terminal(other.env, dir, ["init", "--host", "desk"]);
  await t.answer("How much memory may heatpipe use on desk?", "1");
  await t.answer("How many of its CPUs?", "1");
  await t.answer("Whose projects may run there?", "");
  await t.until(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] setup/, 60_000);
  t.type("\x03");
  expect((await t.end()).code).toBe(130);
  const again = terminal(other.env, dir, ["init", "--host", "desk"]);
  await again.answer("Which command should run first", "cat notes.txt", 90_000);
  expect((await again.end()).code).toBe(0);
  expect(again.text()).not.toMatch(/How much memory|Whose/);
  expect((await other.heatpipe(dir, ["remove", "desk", "--force"])).code).toBe(0);
  expect(await d.exists()).toBe(false);
}, 180_000);

test("nothing is left on the machine, and nothing was ever put there outside of Docker", async () => {
  expect(before.length).toBeGreaterThan(1000); // (or the listing says nothing)
  expect(await d.listing()).toEqual(before);
  expect(await d.exists()).toBe(false);
}, 60_000);
