import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import type { DropletHost } from "../cloud/fake.ts";
import { sh, write } from "../fixtures.ts";
import { terminal } from "../terminal.ts";
import { closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";
import { byHand, closeLaptops, laptop, repo } from "./laptop.ts";
import { type Machine, startMachine } from "./machine.ts";

let m: Machine;
let host: DropletHost;
beforeAll(async () => {
  [m, host] = await Promise.all([startMachine("shell"), dockerDroplets()]);
}, 300_000);
afterAll(async () => {
  await closeLaptops();
  await closeCloudy();
  await host?.removeAll();
});

const own = () => laptop({ config: byHand(m) });

test.concurrent("a terminal in the folder as it is now, at the laptop's own path, and its exit code", async () => {
  const [l, dir] = [await own(), await repo({ "a.txt": "a\n", "sub/b.txt": "b\n" })];
  await write(dir, { "a.txt": "edited\n" });
  const t = terminal(l.env, path.join(dir, "sub"), ["shell"]);
  await t.until("$ ");
  t.type("tty | cut -c1-9; stty size; pwd; cat ../a.txt; git status --porcelain; id -un\r");
  await t.until("M a.txt");
  await t.until(/^hp\r?$/m);
  const seen = t.seen();
  expect(seen).toContain("/dev/pts/");
  expect(seen).toContain("33 101");
  expect(seen).toContain(`${dir}/sub`);
  expect(seen).toContain("edited");
  expect(seen).not.toContain("job control");
  // A program that draws the screen itself moves down a line with a bare newline, and stays in its column.
  t.type("stty -opost; printf 'one\\ntwo'; stty opost\r");
  await t.until("one\ntwo");
  t.type("exit 7\r");
  expect(await t.end()).toEqual({ code: 7, sameTerminal: true });
}, 40_000);

test.concurrent("the window's size is passed on, and Ctrl-C goes to the program in the shell", async () => {
  const [l, dir] = [await own(), await repo()];
  const t = terminal(l.env, dir, ["shell"]);
  await t.until("$ ");
  t.resize(77, 22);
  await Bun.sleep(400);
  t.type("stty size\r");
  await t.until("22 77");
  t.type("sleep 3131; echo after $?\r");
  await Bun.sleep(500);
  t.type("\x03");
  await t.until("$ ");
  t.type("echo still $((40 + 2))\r");
  await t.until("still 42");
  t.type("exit\r");
  expect((await t.end()).sameTerminal).toBe(true);
  expect(await m.sh("pgrep -fxc 'sleep 3131' || true")).toBe("0");
}, 40_000);

test.concurrent("what was made there comes back with --out, and the rest is gone", async () => {
  const [l, dir] = [await own(), await repo()];
  const t = terminal(l.env, dir, ["shell", "--out", "made"]);
  await t.until("$ ");
  t.type("echo result > made; echo other > left; exit\r");
  expect((await t.end()).code).toBe(0);
  expect(await Bun.file(`${dir}/made`).text()).toBe("result\n");
  expect(await Bun.file(`${dir}/left`).exists()).toBe(false);
}, 40_000);

test.concurrent("a lost connection: the shell is still there, and so is what runs in it", async () => {
  const [l, dir] = [await own(), await repo()];
  const t = terminal(l.env, dir, ["shell"]);
  await t.until("$ ");
  t.type("X=remembered; for i in 1 2 3 4 5 6; do echo tick $i; sleep 0.3; done\r");
  await t.until("tick 2");
  l.cut();
  await t.until("tick 6");
  t.type('echo "X is $X"\r');
  await t.until("X is remembered");
  t.type("exit\r");
  expect((await t.end()).sameTerminal).toBe(true);
}, 40_000);

test.concurrent("ended from outside, it leaves the terminal as it was, and nothing on the machine", async () => {
  const [l, dir] = [await own(), await repo()];
  const t = terminal(l.env, dir, ["shell"]);
  await t.until("$ ");
  t.type("sleep 3232\r");
  await Bun.sleep(500);
  Bun.spawnSync(["pkill", "-TERM", "-P", `${t.proc.pid}`]);
  expect((await t.end()).sameTerminal).toBe(true);
  for (let i = 0; i < 100 && (await m.sh("pgrep -fxc 'sleep 3232' || true")) !== "0"; i++) await Bun.sleep(50);
  expect(await m.sh("pgrep -fxc 'sleep 3232' || true")).toBe("0");
}, 40_000);

test.concurrent("without a terminal it says what to use instead", async () => {
  const [l, dir] = [await own(), await repo()];
  const r = await l.heatpipe(dir, ["shell"]);
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("heatpipe run")]);
}, 20_000);

test.concurrent("nothing typed or printed for a while: a warning, then it closes and the machine is free", async () => {
  // Ten minutes of the account's idle time are 6 seconds here, and the minute before them is 1.5.
  const s = await cloudy(host, { times: { here: 200, minute: 600 }, machineTimes: { shellWarn: 1500 } });
  const t = terminal(s.l.env, s.dir, ["shell"]);
  await t.until("$ ");
  t.type("for i in 1 2 3 4 5 6 7 8; do echo busy $i; sleep 1; done\r");
  await t.until("busy 8", 20_000); // (longer than it may be quiet: what prints isn't quiet)
  expect(t.seen()).not.toContain("will close in");
  await t.until("will close in", 10_000);
  t.type("echo typed\r");
  await t.until(/^typed\r?$/m);
  await t.until(/will close in[\s\S]*will close in/, 10_000);
  const end = await t.end();
  expect(end.sameTerminal).toBe(true);
  expect(t.seen()).toContain("nothing was typed or printed");
}, 60_000);

test.concurrent("--keep and a command that fails: the last line names the way in, and everything is there as it was left", async () => {
  const [l, dir] = [await own(), await repo()];
  const fail = ["run", "--keep", "--", "sh", "-c", "echo half > out.txt; echo t > /tmp/trace; exit 3"];
  const r = await l.heatpipe(dir, fail);
  expect(r.code).toBe(3);
  const id = r.stderr
    .trim()
    .split("\n")
    .at(-1)!
    .match(/heatpipe shell --run (\w+)/)?.[1];
  expect(id).toBeString();
  await write(dir, { "a.txt": "changed since\n" });
  for (let i = 0; i < 2; i++) {
    const t = terminal(l.env, dir, ["shell", "--run", id!]);
    await t.until("$ ");
    t.type("cat out.txt a.txt /tmp/trace; echo more >> out.txt\r");
    await t.until(i === 0 ? /half\r?\na\r?\nt/ : /half\r?\nmore\r?\na\r?\nt/);
    t.type("exit\r");
    expect((await t.end()).code).toBe(0);
  }
  expect((await l.heatpipe(dir, ["status"])).stdout).toContain(`heatpipe shell --run ${id}`);
}, 60_000);

test.concurrent("--keep and a command that succeeds keeps nothing", async () => {
  const [l, dir] = [await own(), await repo()];
  const r = await l.heatpipe(dir, ["run", "--keep", "--", "true"]);
  expect([r.code, r.stderr]).toEqual([0, ""]);
  const t = terminal(l.env, dir, ["shell", "--run", "ffffff"]);
  expect((await t.end()).code).toBe(125);
  expect(t.seen()).toContain("ffffff");
}, 40_000);

test.concurrent("a kept folder holds the machine for its hour, then both go", async () => {
  const s = await cloudy(host, {
    more: "idle_minutes = 1\n",
    times: { here: 200, minute: 1000 },
    machineTimes: { keep: 5000 },
  });
  const r = await s.l.heatpipe(s.dir, ["run", "--keep", "--", "false"]);
  const id = r.stderr.match(/--run (\w+)/)![1]!;
  await Bun.sleep(3000);
  expect(s.names().length).toBe(1); // (three times its idle time)
  expect((await s.l.heatpipe(s.dir, ["status"])).stdout).toContain(id);
  for (let i = 0; i < 400 && s.names().length > 0; i++) await Bun.sleep(100);
  expect(s.names()).toEqual([]);
  const t = terminal(s.l.env, s.dir, ["shell", "--run", id]);
  expect((await t.end()).code).toBe(125);
}, 90_000);

test.concurrent("Ctrl-C ends it also while it waits for a machine", async () => {
  const s = await cloudy(host, { saves: false });
  s.fake.next.listAfter = 600_000; // (a machine that takes its time)
  const t = terminal(s.l.env, s.dir, ["shell"]);
  await t.until("starting a machine");
  t.type("\x03");
  expect(await Promise.race([t.end(), Bun.sleep(5000)])).toEqual({ code: 130, sameTerminal: true });
}, 40_000);

test.concurrent("and while its packages are installed, before there is a shell", async () => {
  const [l, dir] = [await own(), await repo({ "heatpipe.toml": '[base]\ninstall = "sleep 4062"\n' }, "slow")];
  sh(dir, "git", "update-ref", "-d", "refs/remotes/origin/main"); // (so there is no base to build)
  const t = terminal(l.env, dir, ["shell"]);
  await t.until("installs them first");
  t.type("\x03");
  expect(await Promise.race([t.end(), Bun.sleep(5000)])).toEqual({ code: 130, sameTerminal: true });
  for (let i = 0; i < 100 && (await m.sh("pgrep -fxc 'sleep 4062' || true")) !== "0"; i++) await Bun.sleep(50);
  expect(await m.sh("pgrep -fxc 'sleep 4062' || true")).toBe("0");
}, 40_000);

test.concurrent("closed because nobody typed, it still brings back --out", async () => {
  const l = await laptop({ config: byHand(m), times: { idle: 4000, here: 200 } });
  const dir = await repo();
  const t = terminal(l.env, dir, ["shell", "--out", "report.txt"]);
  await t.until("$ ");
  t.type("echo an hour of work > report.txt\r");
  expect(await t.end()).toEqual({ code: 125, sameTerminal: true });
  expect(await Bun.file(`${dir}/report.txt`).text()).toBe("an hour of work\n");
}, 40_000);

test.concurrent("a run stopped by its time limit still brings back --out, and says where --keep holds its folder", async () => {
  const [l, dir] = [await own(), await repo()];
  const args = ["run", "--max", "0.03m", "--keep", "--out", "report.txt", "--"];
  const r = await l.heatpipe(dir, [...args, "sh", "-c", "echo result > report.txt; echo said; sleep 60"]);
  expect([r.code, r.stdout, await Bun.file(`${dir}/report.txt`).text()]).toEqual([125, "said\n", "result\n"]);
  expect(r.stderr).toContain("which is the time limit");
  const id = r.stderr.match(/heatpipe shell --run (\w+)/)?.[1];
  const status = (await l.heatpipe(dir, ["status"])).stdout;
  expect(status).toContain(`heatpipe shell --run ${id}`);
  expect(status).not.toContain("\nrunning");
}, 40_000);
