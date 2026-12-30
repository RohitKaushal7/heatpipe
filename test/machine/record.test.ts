import { afterAll, beforeAll, expect, test } from "bun:test";
import { statSync, utimesSync } from "node:fs";
import path from "node:path";
import { anyKey } from "../../src/laptop/heavy.ts";
import type { FromDaemon, Status, ToDaemon } from "../../src/laptop/messages.ts";
import { connectWire } from "../../src/shared/wire.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { write } from "../fixtures.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";

// What the laptop remembers of its machines and runs, and what it says to someone who goes on looking.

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
/** Goes on asking the daemon over one connection, as an open page does. */
async function page(s: Cloudy) {
  if (!s.l.daemon()) await s.l.heatpipe(s.dir, ["status"]); // (which starts the daemon)
  const wire = await connectWire<FromDaemon, ToDaemon>(path.join(s.l.sockets, "daemon.sock"));
  const frames = wire.frames();
  await frames.next(); // (its hello)
  return {
    async look(live = true): Promise<Status> {
      await wire.send(live ? { t: "status", live } : { t: "status" });
      const got = (await frames.next()).value!.msg;
      if (got.t !== "status") throw new Error(`expected a status, got ${got.t}`);
      return got.status;
    },
    close: () => wire.close(),
  };
}

test.concurrent("the record has a run's CPU and memory, and what the machine is", async () => {
  const s = await cloudy(host, { saves: false });
  const busy = "i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done; sleep 1.5; exit 3";
  expect((await s.l.heatpipe(s.dir, ["run", "--", "sh", "-c", busy])).code).toBe(3);
  const [run] = s.l.db().lastRuns(1);
  expect(run).toMatchObject({ code: 3, rule: null, because: null });
  expect(run!.key).toBe(anyKey(["sh", "-c", busy], "")); // (so that heatpipe knows what it needs the next time)
  expect(run!.cpuMs!).toBeGreaterThan(50);
  expect(run!.cpuMs!).toBeLessThan(10_000);
  expect(run!.ram!).toBeGreaterThan(50_000);
  // One that may only use some of the CPUs is another command to the record, which says so.
  const some = await s.l.heatpipe(s.dir, ["run", "--cpus", "2", "--", "nproc"]);
  expect([some.stdout, s.l.db().lastRuns(1)[0]!.cpus, run!.cpus]).toEqual(["2\n", 2, null]);
  expect(s.l.db().lastRuns(1)[0]!.key).not.toBe(anyKey(["nproc"], ""));
  const [m] = s.l.db().past(0).machines;
  expect(m).toMatchObject({ from: "plain", cpus: 16, memory: 32 * 2 ** 30, goneAt: null });
  expect(m!.readyAt!).toBeGreaterThan(m!.madeAt);
}, 60_000);

test.concurrent("two commands that begin alike are two in the record", async () => {
  const s = await cloudy(host, { saves: false });
  const before = `export A=${"x".repeat(300)}; `;
  for (const c of ["true", "false"]) await s.l.heatpipe(s.dir, ["run", "--", "bash", "-c", before + c]);
  const commands = s.l.db().lastRuns(2).map((r) => r.command); // biome-ignore format: a line
  expect(commands.toSorted()).toEqual([`bash -c ${before}false`, `bash -c ${before}true`]);
}, 60_000);

test.concurrent("minutes that went by while there was no daemon arrive with the next one", async () => {
  const minute = 2000;
  const s = await cloudy(host, { saves: false, times: { here: 300, minute }, machineTimes: { minute } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  const times = () =>
    s.l
      .db()
      .past(0)
      .minutes.map((m) => m.at);
  expect(await until(() => times().length >= 2)).toBe(true);
  process.kill(s.l.daemon()!, "SIGKILL");
  const before = times().length;
  await Bun.sleep(3 * minute);
  expect(times().length).toBe(before);
  await s.l.heatpipe(s.dir, ["status"]);
  expect(await until(() => times().length >= before + 3, 5000)).toBe(true);
  // One after the other, with no gap and none twice.
  const all = times();
  for (const [i, at] of all.slice(1).entries()) expect(Math.abs(at - all[i]! - minute)).toBeLessThan(minute / 2);
}, 60_000);

test.concurrent("a page left open doesn't keep a machine", async () => {
  const s = await cloudy(host, { saves: false, more: "idle_minutes = 1\n", times: { here: 300, minute: 3000 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  const p = await page(s);
  const [start, seen] = [performance.now(), new Set<string>()];
  while (s.names().length > 0 && performance.now() - start < 20_000) {
    for (const a of (await p.look()).accounts) if ("machines" in a) for (const m of a.machines) seen.add(m.why);
    await Bun.sleep(200);
  }
  expect(s.names()).toEqual([]);
  expect(seen.has("idle")).toBe(true);
  p.close();
}, 60_000);

test.concurrent("a command that waits is in the status, with what for", async () => {
  const s = await cloudy(host, { saves: false, times: { here: 300 } });
  await write(s.l.configDir, {
    "projects/app.toml": `repo = "github.com/acme/app"\n[base]\ninstall = "sleep 1.5; mkdir -p node_modules"\npackages = ["node_modules"]\n`,
  });
  const p = await page(s);
  expect((await p.look()).waiting).toEqual([]);
  const r = await s.l.start(s.dir, "echo up; sleep 1.5");
  const seen: string[] = [];
  let machine: string | null = null;
  expect(
    await until(async () => {
      const now = await p.look();
      for (const w of now.waiting!) {
        expect(w).toMatchObject({ command: "sh -c echo up; sleep 1.5", account: "work" });
        expect(w.project).toMatch(/^app-/);
        expect(w.for).toBeLessThan(40_000);
        if (w.why === "base") ({ machine } = w);
        if (seen.at(-1) !== w.why) seen.push(w.why);
      }
      if (now.running.length > 0) expect(now.waiting).toEqual([]);
      return now.running.length > 0;
    }, 40_000),
  ).toBe(true);
  expect(seen).toEqual(["machine", "base"]);
  expect(machine as string | null).toBe(s.names()[0]!);
  expect((await r.end()).code).toBe(0);
  p.close();
}, 60_000);

test.concurrent("someone who goes on looking doesn't have the token read, or the cloud asked, each time", async () => {
  const s = await cloudy(host);
  const p = await page(s);
  const file = path.join(s.l.state, "tokens", "work");
  const long = new Date("2027-01-01");
  const wasRead = () => statSync(file).atimeMs !== long.getTime();
  utimesSync(file, long, long);
  // (the sizes there are, once a day, beside the answer: that may come at any moment)
  const isSizes = (call: string) => call.startsWith("GET /v2/sizes");
  const asked = () => s.fake.calls.filter((c) => !isSizes(c)).length;
  const before = s.fake.calls.filter(isSizes).length;
  await p.look();
  const calls = asked();
  for (let i = 0; i < 20; i++) expect((await p.look()).live).toBe(true);
  expect([wasRead(), asked()]).toEqual([false, calls]);
  await until(() => s.fake.calls.filter(isSizes).length > before);
  expect(s.fake.calls.filter(isSizes).length).toBe(before + 1);
  const other = await p.look(false);
  expect([wasRead(), asked() > calls]).toEqual([true, true]);
  expect("live" in other).toBe(false);
  p.close();
}, 30_000);
