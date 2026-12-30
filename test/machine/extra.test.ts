import { afterAll, beforeAll, expect, test } from "bun:test";
import { totalmem } from "node:os";
import type { DropletHost } from "../cloud/fake.ts";
import { write } from "../fixtures.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";
import { GB, needed } from "./needs.ts";

// A second machine in a cloud, for the rare moment when waiting would cost more than it does. A minute is two seconds here.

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
const TIMES = { here: 200, minute: 2000 };
const start = (more = "max_machines = 2\n") => cloudy(host, { saves: false, times: TIMES, more });
/** Runs a script that needs most of a machine, and is known to take so many seconds. */
const large = async (s: Cloudy, script: string, seconds: number) =>
  s.l.start(s.dir, await needed(s.l, s.dir, script, (0.7 * totalmem()) / GB, { seconds }));
const creates = (s: Cloudy) => s.fake.calls.filter((c) => c === "POST /v2/droplets").length;

test.concurrent("a long wait starts one more machine, once. The queue goes there, and it is gone soon after, with the first still up", async () => {
  const s = await start();
  const one = await large(s, "echo one $(hostname); sleep 45", 45);
  await one.until("one ");
  const [first] = s.names();
  const two = await large(s, "echo two; sleep 4", 4);
  const three = await large(s, "echo three; sleep 1", 1);
  await two.until("starting another machine", "err");
  await two.until("because the wait would be", "err");
  await two.until("two");
  await three.until("three");
  expect([one.proc.exitCode, creates(s), s.names().length]).toEqual([null, 2, 2]);
  const on = (text: string) => s.l.db().past(0).runs.findLast((r) => r.command.includes(text) && r.at > Date.now() - 60_000)!.machine; // biome-ignore format: a line
  expect([on("echo one"), on("echo two") === first, on("echo three") === on("echo two")]).toEqual([
    first!,
    false,
    true,
  ]);
  expect(two.said.err.match(/starting another machine/g)?.length).toBe(1);

  const status = (await s.l.heatpipe(s.dir, ["status"])).stdout;
  expect(status).toMatch(new RegExp(`${on("echo two")} +c-16, extra, for`));
  expect(status).not.toMatch(new RegExp(`${first} +c-16, extra`));
  const down = await s.l.heatpipe(s.dir, ["down"]);
  expect([down.code, down.stderr]).toEqual([125, expect.stringContaining(`Which one? ${first}, ${on("echo two")} (extra)`)]); // biome-ignore format: a line

  await Promise.all([two.end(), three.end()]);
  expect(await until(() => s.names().length === 1)).toBe(true); // (after two idle minutes)
  expect([s.names(), one.proc.exitCode]).toEqual([[first!], null]);
  one.proc.kill("SIGKILL");
}, 90_000);

test.concurrent("one that gets room on the first machine meanwhile takes it, and the extra one goes unused", async () => {
  const s = await start();
  const one = await large(s, "echo one; sleep 60", 60);
  await one.until("one");
  const two = await large(s, "echo two", 1);
  await two.until("starting another machine", "err");
  one.proc.kill("SIGINT");
  const end = await two.end();
  expect(end.stdout).toBe("two\n");
  expect(await until(() => s.names().length === 2)).toBe(true);
  const [first] = s.l.db().machines();
  expect(s.l.db().lastRuns(1)[0]!.machine).toBe(first!.name);
  expect(await until(() => s.names().length === 1, 30_000)).toBe(true);
  expect(s.names()).toEqual([first!.name]);
}, 90_000);

test.concurrent("the cloud refuses: that is said once, the queue goes on, and the cloud is asked again only after a while", async () => {
  const s = await start();
  const one = await large(s, "echo one; sleep 34", 100);
  await one.until("one");
  s.fake.next.refuse = { path: "POST /v2/droplets", status: 422, message: "droplet limit reached" };
  const [two, three] = [await large(s, "echo two; sleep 1", 1), await large(s, "echo three", 1)];
  await two.until("droplet limit reached", "err");
  await three.until("droplet limit reached", "err");
  expect(creates(s)).toBe(2);
  await Bun.sleep(15_000);
  expect(creates(s)).toBe(2);
  expect(await until(() => creates(s) === 3, 10_000)).toBe(true); // (ten minutes after the last time)
  const ends = [await one.end(), await two.end(), await three.end()];
  expect(ends.map((e) => [e.code, e.stdout])).toEqual([
    [0, "one\n"],
    [0, "two\n"],
    [0, "three\n"],
  ]);
  expect(ends[1]!.stderr.match(/no machine could be started/g)!.length).toBeLessThanOrEqual(2);
  expect(s.names().length).toBe(1);
}, 90_000);

test.concurrent("the first one goes while the extra one works: its run isn't touched, and it is the one that is used from then on", async () => {
  const s = await start("max_machines = 2\nidle_minutes = 3\n");
  const one = await large(s, "echo one; sleep 60", 60);
  await one.until("one");
  const two = await large(s, "echo two; sleep 20; echo two done", 20);
  await two.until("two\n");
  const [first, extra] = s.l.db().machines().map((m) => m.name); // biome-ignore format: a line
  one.proc.kill("SIGKILL");
  expect(await until(() => !s.names().includes(first!), 15_000)).toBe(true); // (idle for three minutes, which are six seconds)
  expect([s.names(), two.proc.exitCode]).toEqual([[extra!], null]);
  expect((await two.end()).stdout).toBe("two\ntwo done\n");
  // An extra one would go after four seconds. This one is the first now, so it has six.
  await Bun.sleep(4800);
  const three = await s.l.heatpipe(s.dir, ["run", "--", "echo", "three"]);
  expect([three.code, three.stdout, three.stderr, s.names()]).toEqual([0, "three\n", "", [extra!]]);
}, 90_000);

test.concurrent("the connection breaks while the first base is built: the command that waited for it doesn't wait for its own room", async () => {
  const s = await start("");
  const install = "mkdir -p node_modules; sleep 5; touch node_modules/x";
  const base = `[base]\ninstall = "${install}"\npackages = ["node_modules"]\n`;
  await write(s.l.configDir, { "projects/app.toml": `repo = "github.com/acme/app"\n${base}` });
  const one = await large(s, "echo one", 30);
  await one.until("preparing packages", "err");
  await Bun.sleep(2000);
  s.l.cut();
  const end = await Promise.race([one.end(), Bun.sleep(30_000).then(() => null)]);
  expect(end).toMatchObject({ code: 0, stdout: "one\n" });
  expect(one.said.err).not.toContain("in line");
}, 60_000);

test.concurrent("without the setting there is one machine, however long the wait", async () => {
  const s = await start("");
  const one = await large(s, "echo one; sleep 12", 600);
  await one.until("one");
  const two = await large(s, "echo two", 1);
  await two.until("in line", "err");
  expect((await two.end()).stdout).toBe("two\n");
  expect((await one.end()).code).toBe(0);
  expect([creates(s), two.said.err.includes("another machine")]).toEqual([1, false]);
}, 60_000);
