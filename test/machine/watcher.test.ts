import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import worker from "../../src/watcher/worker.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { write } from "../fixtures.ts";
import { terminal } from "../terminal.ts";
import { wrangler } from "../wrangler.ts";
import { closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";

let host: DropletHost;
const sites: { stop(now: boolean): unknown }[] = [];
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  for (const s of sites) s.stop(true);
  await closeCloudy();
  await host?.removeAll();
});
const KEY = "0123456789abcdef".repeat(4);
/** A laptop with a watcher that is in place already. */
async function watched(o: Parameters<typeof cloudy>[1] = {}) {
  const s = await cloudy(host, { saves: false, ...o });
  const tag = async () => `heatpipe-${(await Bun.file(path.join(s.l.configDir, "laptop-id")).text()).trim()}`;
  const env = async () => ({ DO_TOKEN: s.fake.token, KEY, TAG: await tag(), API: s.fake.url });
  const asked: string[] = [];
  const site = Bun.serve({
    ...{ port: 0, hostname: "127.0.0.1" },
    async fetch(req) {
      asked.push(req.headers.get("x-heatpipe-key") ?? "");
      return worker.fetch(req, await env());
    },
  });
  sites.push(site);
  await write(s.l.state, { "tokens/work-watcher-key": KEY });
  s.l.db().setWatcher("work", { url: site.url.origin, ok: true, message: null, askedAt: Date.now() });
  return { ...s, asked, env };
}

test.concurrent("asked once a day; one that doesn't work any more is said by a notification, status and the next command", async () => {
  const s = await watched({ times: { here: 200, askWatcher: 2500 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  expect((await s.l.heatpipe(s.dir, ["status"])).stdout).toContain("watcher: on");
  for (let i = 0; i < 200 && s.asked.length < 2; i++) await Bun.sleep(50);
  expect(s.asked.slice(0, 2)).toEqual([KEY, KEY]);
  expect(s.asked.length).toBeLessThan(4);
  s.fake.next.forbid = ["DELETE /v2/droplets/0"];
  for (let i = 0; i < 200 && s.l.db().watcher("work")?.ok; i++) await Bun.sleep(50);
  expect((await s.l.heatpipe(s.dir, ["status"])).stdout).toContain("! the watcher doesn't work");
  expect((await s.l.heatpipe(s.dir, ["run", "--", "true"])).stderr).toContain("the watcher of");
  expect((await s.l.heatpipe(s.dir, ["run", "--", "true"])).stderr).toBe(""); // (said once a day)
  expect(await s.l.notes()).toContain("doesn't work");
}, 60_000);

for (const has of [true, false])
  test.concurrent(`the laptop stays away during a run: the machine goes off by itself ${has ? "with" : "only with"} a watcher, which then deletes it`, async () => {
    const s = await watched({ times: { here: 200, lost: 2500 }, machineTimes: { silent: 1000 } });
    if (!has) s.l.db().setWatcher("work", null);
    const r = await s.l.start(s.dir, "echo up; sleep 4040");
    await r.until("up");
    await Bun.sleep(500);
    const [name] = s.names();
    process.kill(s.l.daemon()!, "SIGKILL");
    r.proc.kill("SIGKILL");
    s.l.cut();
    const isOff = async () => (await host.status(name!)) === "off";
    for (let i = 0; i < 100 && !(await isOff()); i++) await Bun.sleep(100);
    expect(await isOff()).toBe(has);
    if (!has) return;
    // What was done to it last was its creation; ten minutes later the watcher takes it.
    await worker.scheduled({ scheduledTime: Date.now() }, await s.env());
    expect(s.names()).toEqual([name!]);
    await worker.scheduled({ scheduledTime: Date.now() + 11 * 60_000 }, await s.env());
    expect(s.names()).toEqual([]);
  }, 60_000);

test.concurrent("init offers it: a token of its own that can only read and delete, and then it is on", async () => {
  const s = await cloudy(host, { saves: false, times: { here: 200 } });
  const w = await wrangler();
  const t = terminal({ ...s.l.env, HEATPIPE_WRANGLER: w.program[0] }, s.dir, ["init"]);
  await t.answer("The first command to run?", "cat a.txt");
  await t.answer("Add it?", "");
  await t.answer('In the Cloudflare account "Mine"?', "");
  await t.answer("Token for the watcher (it isn't shown):", s.fake.token);
  await t.until("can also make machines");
  s.fake.next.forbid = ["POST /v2/droplets"];
  await t.answer(/can also make[\s\S]*Token for the watcher \(it isn't shown\):/, s.fake.token);
  await t.until("the watcher looks every 5 minutes");
  s.fake.next.forbid = undefined;
  expect((await t.end()).code).toBe(0);
  expect(t.seen()).not.toContain(s.fake.token);
  expect(JSON.parse(await w.read("given")).DO_TOKEN).toBe(s.fake.token);
  expect((await s.l.heatpipe(s.dir, ["status"])).stdout).toContain("watcher: on");
  // It isn't offered a second time.
  const again = terminal(s.l.env, s.dir, ["init"]);
  await again.answer("The first command to run?", "true");
  expect((await again.end()).code).toBe(0);

  const off = terminal({ ...s.l.env, HEATPIPE_WRANGLER: w.program[0] }, s.dir, ["watcher", "off"]);
  await off.answer('In the Cloudflare account "Mine"?', "");
  expect((await off.end()).code).toBe(0);
  expect((await s.l.heatpipe(s.dir, ["status"])).stdout).toContain("no watcher");
}, 90_000);

test.concurrent("an agent can't set one up", async () => {
  const s = await cloudy(host);
  expect(await s.l.heatpipe(s.dir, ["watcher", "on"])).toMatchObject({
    code: 125,
    stderr: expect.stringContaining("Only a person"),
  });
}, 30_000);
