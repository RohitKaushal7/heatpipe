import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { makeBox } from "../../src/laptop/box.ts";
import { resolveProject } from "../../src/laptop/config.ts";
import { anyKey } from "../../src/laptop/heavy.ts";
import type { FromDaemon, Status, ToDaemon } from "../../src/laptop/messages.ts";
import { connectWire } from "../../src/shared/wire.ts";
import { sh, write } from "../fixtures.ts";
import { terminal } from "../terminal.ts";
import { desk, onDesk } from "./box.ts";
import { closeLaptops, laptop, repo } from "./laptop.ts";

// Commands on a machine that hasn't room for all of them: 2 GB and 4 CPUs. What each of them needs is written into the record
// beforehand, as if it had run there.

const GB = 2 ** 30;
let d: Awaited<ReturnType<typeof desk>>;
beforeAll(async () => {
  d = await desk("queue");
  await makeBox({ ...d.account, memory: 2, cpus: 4 }, { memory: 2 * GB, cpus: 4 }, () => {});
  const s = await start();
  await s.l.heatpipe(s.dir, ["run", "--", "true"]); // (which sets heatpipe up in it)
}, 300_000);
afterEach(closeLaptops);
afterAll(closeLaptops);

const until = async (what: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await what()) return true;
  return false;
};
async function start(more = "") {
  const l = await laptop({ config: onDesk(`memory = 2\ncpus = 4\n${more}`), env: d.env, times: { here: 300 } });
  const dir = await repo();
  const { key: project } = await resolveProject(dir, l.configDir);
  let n = 0;
  return {
    ...{ l, dir, project },
    /** As if this had run three times and needed so much. */
    needs(script: string, gb: number, o: { seconds?: number; cores?: number } = {}) {
      const { seconds = 30, cores = 0.1 } = o;
      for (let i = 0; i < 3; i++) {
        const at = Date.now() - 3_600_000 + n++;
        const id = `seed${n}${crypto.randomUUID().slice(0, 4)}`;
        const run = { id, machine: "host:desk:desk", project, command: script, pid: 1, pidStart: "1", at };
        l.db().startRun({ ...run, key: anyKey(["sh", "-c", script], "") });
        l.db().endRun(id, { code: 0, at: at + seconds * 1000, cpuMs: cores * seconds * 1000, ram: gb * GB });
      }
      return script;
    },
    /** What really ran, the oldest first. */
    ran: () => l.db().past(Date.now() - 1_800_000).runs.map((r) => r.command), // biome-ignore format: a line
    async waiting(): Promise<NonNullable<Status["waiting"]>> {
      const wire = await connectWire<FromDaemon, ToDaemon>(path.join(l.sockets, "daemon.sock"));
      const frames = wire.frames();
      await frames.next(); // (its hello)
      await wire.send({ t: "status", live: true });
      const got = (await frames.next()).value!.msg;
      wire.close();
      return got.t === "status" ? got.status.waiting! : [];
    },
  };
}
/** What was said about waiting. */
const lines = (err: string) => err.split("\n").filter((x) => x.includes("waiting for"));

test("two that don't fit together: the second waits, says so once, and runs when the first is over", async () => {
  const s = await start();
  const one = await s.l.start(s.dir, s.needs("echo one; sleep 4", 1.2));
  await one.until("one");
  const two = await s.l.start(s.dir, s.needs("echo two; sleep 1", 1.2));
  const three = await s.l.start(s.dir, s.needs("echo three", 0.5));
  await three.until("three"); // (there is room for that)
  expect(await until(async () => (await s.waiting()).length === 1)).toBe(true);
  expect((await s.waiting())[0]).toMatchObject({
    ...{ machine: "host:desk:desk", project: s.project, command: "sh -c echo two; sleep 1" },
    ...{ root: s.dir, folder: "", branch: "main" },
    room: { nth: 1, lacks: "memory", needs: expect.closeTo(1.2 * GB, -6) },
  });
  expect(two.said.out).toBe("");
  expect((await one.end()).code).toBe(0);
  const end = await two.end();
  expect([end.code, end.stdout]).toEqual([0, "two\n"]);
  const record = s.l.db().past(Date.now() - 1_800_000).runs;
  expect(record.find((r) => r.command.includes("echo two"))).toMatchObject({ root: s.dir, folder: "", branch: "main" });
  expect(lines(end.stderr)).toEqual([
    expect.stringMatching(
      /^heatpipe: waiting for room on desk: needs about 1\.2 GB, 0\.[2-8] GB free\. 1st in line, less than a minute$/,
    ),
  ]);
  expect(await s.waiting()).toEqual([]);
}, 60_000);

test("one that waits and is ended, by Ctrl-C or by force, leaves the queue, and nothing of it runs", async () => {
  const s = await start();
  const one = await s.l.start(s.dir, s.needs("echo one; sleep 5", 1.2));
  await one.until("one");
  const two = await s.l.start(s.dir, s.needs("echo two", 1.2));
  await two.until("waiting for room", "err");
  const three = await s.l.start(s.dir, s.needs("echo three", 1.3));
  await three.until("2nd in line", "err");
  two.proc.kill("SIGINT");
  expect((await two.end()).code).toBe(130);
  three.proc.kill("SIGKILL");
  await three.end();
  expect(await until(async () => (await s.waiting()).length === 0)).toBe(true);
  const four = await s.l.start(s.dir, s.needs("echo four", 1.4));
  await four.until("1st in line", "err");
  expect((await one.end()).code).toBe(0);
  expect((await four.end()).stdout).toBe("four\n");
  expect(s.ran().map((c) => /echo (\w+)/.exec(c)![1])).toEqual(["one", "four"]);
}, 60_000);

test("it runs the files as they were when it was typed, whatever is edited, committed or switched to while it waits", async () => {
  const s = await start();
  const one = await s.l.start(s.dir, s.needs("echo one; sleep 5", 1.2));
  await one.until("one");
  await write(s.dir, { "a.txt": "typed\n", "new.txt": "new\n" });
  const look = "cat a.txt new.txt; ls; git log -1 --format=%s; git branch --show-current";
  const two = await s.l.start(s.dir, s.needs(look, 1.2));
  await two.until("waiting for room", "err");
  await write(s.dir, { "a.txt": "later\n", "other.txt": "x\n" });
  sh(s.dir, "git", "rm", "-q", "--cached", "a.txt");
  sh(s.dir, "git", "add", "other.txt");
  sh(s.dir, "git", "commit", "-qm", "later");
  sh(s.dir, "git", "checkout", "-q", "-b", "elsewhere");
  sh(s.dir, "rm", "a.txt", "new.txt");
  await one.end();
  const end = await two.end();
  expect(end.stdout).toBe("typed\nnew\na.txt\nnew.txt\none\nmain\n");
}, 60_000);

test("kill -9 on the daemon: all that wait find the next one, keep their order, and run once", async () => {
  const s = await start();
  const one = await s.l.start(s.dir, s.needs("echo one; sleep 6", 1.2));
  await one.until("one");
  const rest = [];
  for (const name of ["two", "three", "four"]) {
    const r = await s.l.start(s.dir, s.needs(`echo ${name}; sleep 1`, 1.2));
    await r.until("in line", "err");
    rest.push(r);
  }
  const first = s.l.daemon()!;
  process.kill(first, "SIGKILL");
  await Bun.sleep(1500);
  expect(rest.map((r) => r.said.out)).toEqual(["", "", ""]); // (the new one knows of the first, which goes on)
  const ends = [await one.end()];
  for (const r of rest) ends.push(await r.end());
  expect(ends.map((e) => [e.code, e.stdout])).toEqual(["one", "two", "three", "four"].map((n) => [0, `${n}\n`]));
  expect(s.l.daemon()).not.toBe(first);
  expect(s.ran().map((c) => /echo (\w+)/.exec(c)![1])).toEqual(["one", "two", "three", "four"]);
}, 60_000);

test("a shell doesn't wait, and neither does one that was small the last three times", async () => {
  const s = await start();
  const one = await s.l.start(s.dir, s.needs("echo one; sleep 12", 1.9));
  await one.until("one");
  const r = await s.l.heatpipe(s.dir, ["run", "--", "sh", "-c", s.needs("echo small", 0.4, { seconds: 2 })]);
  expect([r.code, r.stdout, r.stderr]).toEqual([0, "small\n", ""]);
  const t = terminal(s.l.env, s.dir, ["shell"]);
  await t.until(/\$ $/);
  t.type("echo $((6*7)); exit\r");
  await t.until("42");
  await t.end();
  const open = terminal(s.l.env, s.dir, ["shell"]);
  await open.until(/\$ $/);
  expect((await s.l.heatpipe(s.dir, ["run", "--", "sh", "-c", s.needs("echo beside", 0.05)])).stdout).toBe("beside\n");
  open.type("exit\r");
  await open.end();
  expect(one.proc.exitCode).toBeNull();
  one.proc.kill("SIGKILL");
}, 60_000);

test("one that needs more than the machine has runs alone", async () => {
  const s = await start();
  const one = await s.l.start(s.dir, s.needs("echo one; sleep 3", 0.3));
  await one.until("one");
  const huge = await s.l.start(s.dir, s.needs("echo huge; sleep 2", 64));
  await huge.until("needs about 2 GB", "err");
  await one.end();
  await huge.until("huge");
  const after = await s.l.start(s.dir, s.needs("echo after", 0.3));
  await after.until("waiting for room", "err");
  expect(huge.proc.exitCode).toBeNull();
  expect((await huge.end()).code).toBe(0);
  expect((await after.end()).stdout).toBe("after\n");
}, 60_000);

test("processors count too, as many as a command had the last times", async () => {
  const s = await start();
  // (with something to spare: what else this laptop does counts as well, and the other tests do a lot)
  const one = await s.l.start(s.dir, s.needs("echo one; sleep 4", 0.1, { cores: 3 }));
  await one.until("one");
  const two = await s.l.start(s.dir, s.needs("echo two", 0.1, { cores: 3.5 }));
  await two.until("its CPUs are busy", "err");
  expect(two.said.out).toBe("");
  expect((await one.end()).code).toBe(0);
  expect((await two.end()).stdout).toBe("two\n");
}, 60_000);

test("one that the kernel killed for its memory is told how much it had, and waits for more the next time", async () => {
  const s = await start();
  // One that fails for its own reasons, long after that, and has next to nothing.
  const quiet = await s.l.start(s.dir, "echo quiet; sleep 6; exit 1");
  await quiet.until("quiet");
  const eat = `bun -e 'const all = []; for (;;) { all.push(Buffer.alloc(1e8, 1)); await Bun.sleep(60); }'`;
  const r = await s.l.heatpipe(s.dir, ["run", "--", "sh", "-c", eat]);
  expect(r.code).not.toBe(0);
  expect(r.stderr).toMatch(
    /the machine \(2 GB\) ran out of memory during this run, so the kernel killed a program\. The run had 1\.\d GB\. The next time, heatpipe waits until there is more/,
  );
  await until(() => s.l.db().lastRuns(1)[0]!.ram !== null);
  expect(s.l.db().lastRuns(1)[0]!.ram!).toBeGreaterThan(1.6 * GB);
  const its = await quiet.end();
  expect([its.code, its.stderr]).toEqual([1, ""]);
  await until(() => s.l.db().openRuns().length === 0);
  expect(
    s.l
      .db()
      .lastRuns(2)
      .find((r) => r.command.includes("quiet"))!.ram! / GB,
  ).toBeLessThan(0.2);
  const one = await s.l.start(s.dir, s.needs("echo one; sleep 3", 0.5));
  await one.until("one");
  const again = await s.l.start(s.dir, eat);
  await again.until("waiting for room", "err");
  again.proc.kill("SIGKILL");
  await one.end();
}, 60_000);
