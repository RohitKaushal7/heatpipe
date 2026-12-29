import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Detail, Glance } from "../../src/status/glance.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";

// What a desktop's bar goes by: a file that the daemon keeps, and for an open panel `heatpipe status --follow`.

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  await closeCloudy();
  await host?.removeAll();
});
const start = (times = {}) =>
  cloudy(host, { saves: false, times: { here: 1000, unanswered: 1000, unknown: 1000, ...times } });
const fileOf = (s: Cloudy) => path.join(s.l.sockets, "heatpipe.json");
const read = (s: Cloudy): (Glance & { at: number }) | null =>
  existsSync(fileOf(s)) ? JSON.parse(readFileSync(fileOf(s), "utf8")) : null;
async function until(s: Cloudy, what: (g: Glance & { at: number }) => boolean, ms = 40_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
    const g = read(s);
    if (g && what(g)) return g;
  }
  throw new Error(`it never came. Last: ${JSON.stringify(read(s))}`);
}

test.concurrent("the file follows a machine from its start to its end, and then stays as it is", async () => {
  const s = await start();
  const busy = "echo up; end=$(($(date +%s) + 12)); while [ $(date +%s) -lt $end ]; do :; done";
  const r = s.l.start(s.dir, busy);
  const first = await until(s, (g) => g.state === "starting");
  expect(first).toMatchObject({ v: 1, machines: 1, needs: null, goesAt: null, first: { waits: true } });
  expect(first.first!.command).toStartWith("echo up;");
  await (await r).until("up");
  // Within a few seconds it says how busy the machine is, by itself.
  const hot = await until(s, (g) => g.state === "running" && g.heat.some((h) => h > 5), 9000);
  expect([hot.heat.length, hot.first!.waits, hot.more]).toEqual([6, false, 0]);
  expect(statSync(fileOf(s)).mode & 0o777).toBe(0o600);
  await (await r).end();
  const idle = await until(s, (g) => g.state === "idle" && g.goesAt !== null);
  expect(idle.first).toBeNull();
  expect(Math.abs(idle.goesAt! - Date.now() - 600_000)).toBeLessThan(8000);
  // It is seen to be alive while the machine is up.
  await until(s, (g) => g.at > idle.at + 900);
  expect((await s.l.heatpipe(s.dir, ["down"])).code).toBe(0);
  await until(s, (g) => g.state === "none");
  const before = statSync(fileOf(s)).mtimeMs;
  await Bun.sleep(3000);
  expect(statSync(fileOf(s)).mtimeMs).toBe(before);
  expect(readdirSync(s.l.sockets).filter((f) => f.startsWith("heatpipe.json"))).toEqual(["heatpipe.json"]);
}, 90_000);

test.concurrent("--follow has the command by a name that heatpipe stop takes", async () => {
  const s = await start();
  const r = await s.l.start(s.dir, "echo up; sleep 60");
  await r.until("up");
  const proc = s.l.spawn(s.dir, ["status", "--follow"]);
  let [text, stopped] = ["", false];
  for await (const chunk of proc.stdout) {
    text += Buffer.from(chunk).toString();
    const lines = text.split("\n").slice(0, -1);
    const d = lines.map((l) => JSON.parse(l) as Detail).at(-1);
    const run = d?.machines[0]?.runs[0];
    if (run && !stopped) {
      stopped = true;
      expect(run).toMatchObject({ project: "app", waits: null });
      expect((await s.l.heatpipe(s.dir, ["stop", run.id!])).code).toBe(0);
      expect((await r.end()).code).toBe(143);
    }
    if (stopped && d?.last[0]?.code === 143) break;
  }
  proc.kill();
  expect(stopped).toBe(true);
}, 60_000);
