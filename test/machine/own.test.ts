import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { terminal } from "../terminal.ts";
import { desk } from "./box.ts";
import { closeLaptops, type Laptop, laptop, repo } from "./laptop.ts";

// heatpipe init and heatpipe remove for a machine of one's own, as a person types them.

let d: Awaited<ReturnType<typeof desk>>;
let l: Laptop;
let dir: string;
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
  l = await laptop({ config: CLOUD, env: d.env, times: { here: 300 } });
  dir = await repo({ "notes.txt": "a\n" }, "shop");
}, 300_000);
afterAll(closeLaptops);
const config = () => Bun.file(path.join(l.configDir, "config.toml")).text();

test("a machine that can't be used is said to be, with the reason, and nothing is written", async () => {
  const t = terminal(l.env, dir, ["init", "--host", "blink"]);
  await t.until("blink can't be reached: ssh: connect to host blink port 22: No route to host");
  await t.answer(/Its name.*\n?.*$/, "-oProxyCommand=id");
  await t.until("can't be the name of a machine");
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
  await t.until(/desk: .+, \d+ CPUs, \d+ GB, Docker \d+/);
  await t.answer("Memory it may use, in GB:", "1");
  await t.answer("CPUs it may use:", "1");
  await t.answer("Whose projects may run there?", "");
  await t.answer("The first command to run?", "cat notes.txt; nproc", 90_000);
  expect((await t.end()).code).toBe(0);
  const seen = t.seen();
  for (const text of ["opens no port", "✓ container", "✓ setup", "a\r\n1\r\n", "Done. Try"])
    expect(seen).toContain(text);
  expect(await config()).toBe(
    CLOUD.replace(
      "# Work",
      '[accounts.desk]\nhost = "desk"\nowners = ["acme"]\nmemory = 1   # GB. Without it, all there is\ncpus = 1   # Without it, all there are\n\n# Work',
    ),
  );
  expect(await l.heatpipe(dir, ["run", "--", "cat", "notes.txt"])).toMatchObject({
    code: 0,
    stdout: "a\n",
    stderr: "",
  });
}, 180_000);

test("a second time it only asks about the project", async () => {
  const t = terminal(l.env, dir, ["init"]);
  await t.answer("The first command to run?", "true");
  expect((await t.end()).code).toBe(0);
  expect(t.seen()).not.toMatch(/Memory it may use|Whose|Token/);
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
  expect([again.code, again.stderr]).toEqual([125, expect.stringContaining("no container on desk")]);
}, 120_000);
