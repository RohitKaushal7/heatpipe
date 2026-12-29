import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { identity } from "../../src/laptop/process.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { write } from "../fixtures.ts";
import { closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets, UBUNTU } from "./droplets.ts";

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
// (not after each: they run at the same time)
afterAll(async () => {
  await closeCloudy();
  await host?.removeAll();
});

const start = (o: Parameters<typeof cloudy>[1] = {}) => cloudy(host, o);
const until = async (what: () => boolean | Promise<boolean>, ms = 40_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await what()) return true;
  return false;
};

test.concurrent("heatpipe run on nothing: a machine is made, the right files are there, and it is gone afterwards", async () => {
  const s = await start({ more: "idle_minutes = 1\n", times: { here: 300, minute: 5000 } });
  await write(s.dir, { "a.txt": "edited\n" });
  const r = await s.l.heatpipe(s.dir, ["run", "--", "cat", "a.txt"]);
  expect([r.code, r.stdout]).toEqual([0, "edited\n"]);
  expect(r.stderr).toContain("starting a machine");
  const [name] = s.names();
  expect(name).toMatch(/^heatpipe-[a-z]{6}$/);
  expect(
    await host.sh(name!, "sh /usr/local/lib/heatpipe/off.sh ours; echo $?; systemctl is-active heatpipe-firewall"),
  ).toBe("0\nactive");
  const again = await s.l.heatpipe(s.dir, ["run", "--", "echo", "second"]);
  expect([again.stdout, again.stderr]).toEqual(["second\n", ""]);
  const status = await s.l.heatpipe(s.dir, ["status"]);
  expect(status.stdout).toContain(name!);
  expect(status.stdout).toContain("of $50");
  expect(status.stdout).toContain("echo second");
  expect(status.stdout).toContain("idle");
  expect(s.names()).toEqual([name!]);
  expect(await until(() => s.names().length === 0 && s.l.db().machines().length === 0, 40_000)).toBe(true);
}, 60_000);

test.concurrent("from the cloud's plain Ubuntu it is set up first", async () => {
  const s = await start({ image: UBUNTU });
  const r = await s.l.heatpipe(s.dir, ["run", "--", "sh", "-c", "id -un; cat a.txt"]);
  expect([r.code, r.stdout]).toEqual([0, "hp\na\n"]);
}, 60_000);

test.concurrent("an edit made while the machine starts isn't in that run", async () => {
  const s = await start();
  const r = await s.l.start(s.dir, "cat a.txt");
  await r.until("starting a machine", "err");
  // (the folder is looked at meanwhile, and its index is put in place when that is done)
  const isTaken = () => new Bun.Glob("folders/*/index.*").scanSync({ cwd: s.l.state }).next().done === false;
  for (let i = 0; i < 200 && !isTaken(); i++) await Bun.sleep(20);
  await write(s.dir, { "a.txt": "later\n" });
  expect((await r.end()).stdout).toBe("a\n");
}, 60_000);

test.concurrent("someone deletes the machine during a run: 125, said, and not run again", async () => {
  const s = await start({ times: { unanswered: 1000, unknown: 1000 } });
  const r = await s.l.start(s.dir, "echo up; sleep 30");
  await r.until("up");
  const [m] = [...s.fake.machines.values()];
  s.fake.machines.delete(`${m!.id}`);
  await host.remove(m!.name);
  const end = await r.end();
  expect(end.code).toBe(125);
  expect(end.stderr).toContain("doesn't run the command again automatically");
  expect(s.names()).toEqual([]);
}, 90_000);

test.concurrent("the daemon is killed while a machine starts: the command gets that machine, and no second one is made", async () => {
  const s = await start();
  const r = await s.l.start(s.dir, "echo here");
  await r.until("starting a machine", "err");
  expect(await until(() => s.fake.machines.size === 1)).toBe(true);
  process.kill(s.l.daemon()!, "SIGKILL");
  expect(await r.end()).toMatchObject({ code: 0, stdout: "here\n" });
  expect(s.fake.calls.filter((c) => c === "POST /v2/droplets").length).toBe(1);
}, 60_000);

test.concurrent("down: with a run going it refuses without a terminal, and does it with --force", async () => {
  const s = await start({ times: { unanswered: 1000, unknown: 1000 } });
  const r = await s.l.start(s.dir, "echo up; sleep 30");
  await r.until("up");
  const elsewhere = { id: "abcdef", machine: "host:mine:box", project: "x", command: "on another machine" };
  s.l.db().startRun({ ...elsewhere, pid: process.pid, pidStart: identity(process.pid)!, at: Date.now() });
  const no = await s.l.heatpipe(s.dir, ["down"]);
  expect(no.code).toBe(125);
  expect(no.stderr).not.toContain("on another machine");
  expect(no.stderr).toContain("sleep 30");
  expect(no.stderr).toContain("--force");
  expect(s.names().length).toBe(1);
  const yes = await s.l.heatpipe(s.dir, ["down", "--force"]);
  expect(yes.code).toBe(0);
  expect(s.names()).toEqual([]);
  expect((await r.end()).code).toBe(125);
  expect((await s.l.heatpipe(s.dir, ["down"])).stderr).toContain("no machine");
}, 60_000);

test.concurrent("a machine that isn't in the record is named by status, and never deleted by --force alone", async () => {
  const s = await start();
  await s.l.heatpipe(s.dir, ["status"]); // (makes the laptop's id)
  const id = await s.l.id();
  s.fake.plant({ name: "heatpipe-strayy", tags: ["heatpipe", `heatpipe-${id}`] });
  s.fake.plant({ name: "somebody-elses", tags: ["production"] });
  const status = await s.l.heatpipe(s.dir, ["status"]);
  expect(status.stdout).toContain("heatpipe-strayy");
  expect(status.stdout).not.toContain("somebody-elses");
  for (const args of [
    ["down", "--force"],
    ["down", "--force", "heatpipe-strayy"],
    ["down", "--force", "somebody-elses"],
  ])
    expect((await s.l.heatpipe(s.dir, args)).code).toBe(125);
  expect(s.names().sort()).toEqual(["heatpipe-strayy", "somebody-elses"]);
}, 30_000);

test.concurrent("what stands in the way is said in words: no token, a wrong one, a run too long", async () => {
  const none = await start({ token: "" });
  const a = await none.l.heatpipe(none.dir, ["run", "--", "true"]);
  expect([a.code, a.stderr]).toEqual([125, expect.stringContaining("heatpipe init")]);
  const wrong = await start({ token: "dop_v1_nonsense" });
  const b = await wrong.l.heatpipe(wrong.dir, ["run", "--", "true"]);
  expect([b.code, b.stderr]).toEqual([125, expect.stringContaining("Unable to authenticate")]);
  expect(b.stderr).not.toContain("nonsense");
  for (const max of ["24h", "2d", "0h"]) {
    const c = await wrong.l.heatpipe(wrong.dir, ["run", "--max", max, "--", "true"]);
    expect([max, c.code]).toEqual([max, 125]);
  }
}, 30_000);

test.concurrent("a run longer than --max is stopped, on a machine as in the configuration", async () => {
  const s = await start();
  const r = await s.l.heatpipe(s.dir, ["run", "--max", "0.0003h", "--", "sleep", "30"]);
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("--max")]);
}, 60_000);

test.concurrent("the token is on no machine, in no log and in nothing heatpipe prints", async () => {
  const s = await start();
  const r = await s.l.heatpipe(s.dir, [
    "run",
    "--",
    "sh",
    "-c",
    "env; cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n'",
  ]);
  const status = await s.l.heatpipe(s.dir, ["status", "--json"]);
  const [name] = s.names();
  const there = await host.sh(
    name!,
    `grep -rl '${s.fake.token}' /etc /root /run /var/lib/heatpipe /usr/local/lib 2>/dev/null | wc -l`,
  );
  expect(there).toBe("0");
  const log = await Bun.file(path.join(s.l.state, "daemon.log")).text();
  for (const text of [r.stdout, r.stderr, status.stdout, log, ...s.fake.bodies])
    expect(text).not.toContain(s.fake.token);
  expect(JSON.parse(status.stdout).accounts[0].machines[0].name).toBe(name);
  const args = Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString();
  expect(args).not.toContain(s.fake.token);
}, 60_000);
