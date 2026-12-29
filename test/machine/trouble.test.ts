import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { DropletHost } from "../cloud/fake.ts";
import { write } from "../fixtures.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";

// What an independent review found: each of these left a machine running for good, lost a run, or kept a command waiting.

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  await closeCloudy();
  await host?.removeAll();
});
const FAST = { minute: 1000, here: 200, grace: 500, unanswered: 1500, unknown: 1000 };
const IDLE = "idle_minutes = 2\n";
const until = async (what: () => boolean | Promise<boolean>, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await what()) return true;
  return false;
};
const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, Bun.sleep(ms).then(() => "still waiting" as const)]);
const token = (s: Cloudy, name: string, text = s.fake.token) =>
  writeFile(path.join(s.l.state, "tokens", name), text, { mode: 0o600 });
const configOf = (s: Cloudy) => path.join(s.l.configDir, "config.toml");
const change = async (s: Cloudy, to: (text: string) => string) =>
  writeFile(configOf(s), to(await Bun.file(configOf(s)).text()));
/** As when the laptop slept: the machine is gone, and every connection dead. */
async function vanish(s: Cloudy) {
  const [m] = [...s.fake.machines.values()];
  s.fake.machines.delete(`${m!.id}`);
  await host.remove(m!.name);
}

test.concurrent("a command killed while its connection is dead: its run is cancelled all the same, and the machine goes", async () => {
  const s = await cloudy(host, { more: IDLE, saves: false, times: FAST });
  const r = await s.l.start(s.dir, "echo up; sleep 4031");
  await r.until("up");
  for (const pid of s.l.ssh()) process.kill(pid, "SIGSTOP"); // (the network is gone, and nobody has noticed)
  r.proc.kill("SIGKILL");
  await Bun.sleep(1000);
  expect(s.l.db().openRuns().length).toBe(1); // (sent isn't received)
  s.l.cut();
  await s.goes();
  expect(s.l.db().openRuns()).toEqual([]);
}, 100_000);

test.concurrent("a run that reached the machine after its command was given up is ended there", async () => {
  const s = await cloudy(host, { more: IDLE, saves: false, times: FAST });
  const r = await s.l.start(s.dir, "echo up; sleep 4034");
  await r.until("up");
  const [run] = s.l.db().openRuns();
  s.l.db().endRun(run!.id, { code: null, at: Date.now() }); // (what a cancel that came too early leaves)
  r.proc.kill("SIGKILL");
  await s.goes();
}, 100_000);

test.concurrent("daemon and command both gone during a run, and nobody runs heatpipe again: the check ends it", async () => {
  const s = await cloudy(host, { more: IDLE, saves: false, times: FAST });
  const r = await s.l.start(s.dir, "echo up; sleep 2; echo result");
  await r.until("up");
  process.kill(s.l.daemon()!, "SIGKILL"); // (a logout, a restart, the laptop out of memory)
  r.proc.kill("SIGKILL");
  s.l.cut();
  await Bun.sleep(2500);
  await s.l.heatpipe(s.dir, ["check"]);
  expect([s.names().length, s.l.db().openRuns()]).toEqual([1, []]);
  await Bun.sleep(3000);
  expect((await s.l.heatpipe(s.dir, ["check"])).stdout).toContain("left behind");
  expect(s.names()).toEqual([]);
}, 100_000);

test.concurrent("a mistake in config.toml: the machine goes all the same, and status says what is wrong", async () => {
  const s = await cloudy(host, { more: IDLE, saves: false, times: FAST });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  await change(s, (text) => `${text}idle_minuts = 5\n`);
  expect((await s.l.heatpipe(s.dir, ["status"])).stdout).toContain("idle_minuts");
  expect(await until(async () => (await s.l.notes()).includes("idle_minuts"))).toBe(true);
  await s.goes();
}, 100_000);

test.concurrent("the check doesn't mind the mistake either", async () => {
  const s = await cloudy(host, { more: IDLE, saves: false, times: FAST });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  process.kill(s.l.daemon()!, "SIGKILL");
  await change(s, (text) => `${text}idle_minuts = 5\n`);
  await Bun.sleep(3000);
  expect((await s.l.heatpipe(s.dir, ["check"])).stdout).toContain("left behind");
  expect(s.names()).toEqual([]);
}, 100_000);

test.concurrent("a renamed account: its machine is looked after as before, and down finds it", async () => {
  const s = await cloudy(host, { more: "idle_minutes = 60\n", saves: false, times: FAST });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  const [name] = s.names();
  await change(s, (text) => text.replace("accounts.work", "accounts.acme"));
  await token(s, "acme");
  process.kill(s.l.daemon()!, "SIGKILL"); // (the next one has never seen the old name in the configuration)
  expect((await s.l.heatpipe(s.dir, ["status"])).stdout).toContain(name!);
  expect(await s.l.heatpipe(s.dir, ["down", "--force", name!])).toMatchObject({ code: 0 });
  expect(s.names()).toEqual([]);
}, 100_000);

test.concurrent("an account whose token is gone doesn't keep the daemon from another account's machine", async () => {
  const s = await cloudy(host, { more: IDLE, saves: false, times: FAST });
  await change(s, (text) => `${text}\n[accounts.old]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\n`);
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  const [e] = s.l.db().machines();
  s.l.db().addMachine({ ...e!, name: "heatpipe-oldold", account: "old", id: "77", madeAt: e!.madeAt - 60_000 });
  await s.goes();
}, 100_000);

test.concurrent("a daemon killed between close and delete: the next command isn't stuck", async () => {
  const s = await cloudy(host, { more: IDLE, saves: false, times: FAST });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  let died = false;
  s.fake.hooks.before = (call) => {
    if (died || !call.startsWith("DELETE")) return;
    died = true;
    process.kill(s.l.daemon()!, "SIGKILL");
    s.fake.next.busy = 1;
  };
  expect(await until(() => died)).toBe(true);
  expect(await within(20_000, (await s.l.start(s.dir, "echo ran")).end())).toMatchObject({ code: 0, stdout: "ran\n" });
}, 100_000);

test.concurrent("the machine went while the laptop slept: the first command afterwards gets another", async () => {
  const s = await cloudy(host, { saves: false, times: { here: 200 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  await Bun.sleep(1000);
  await vanish(s);
  s.l.cut();
  await Bun.sleep(300);
  expect(await within(40_000, (await s.l.start(s.dir, "echo ran")).end())).toMatchObject({ code: 0, stdout: "ran\n" });
}, 100_000);

test.concurrent("the same, and the check is the first to notice", async () => {
  const s = await cloudy(host, { saves: false, times: { here: 200, unanswered: 15_000 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  s.fake.next.portal = "ok"; // (awake, and the network isn't there yet)
  await vanish(s);
  s.l.cut();
  await Bun.sleep(1000);
  const r = await s.l.start(s.dir, "echo ran");
  await Bun.sleep(500);
  s.l.db().dropMachine(s.l.db().machines()[0]!.name, "the cloud doesn't know it any more"); // (what the check does)
  s.fake.next.portal = undefined;
  expect(await within(40_000, r.end())).toMatchObject({ code: 0, stdout: "ran\n" });
}, 100_000);

test.concurrent("an install that hangs counts into the longest a run may take", async () => {
  const s = await cloudy(host, { machineTimes: { building: 1000 } });
  await write(s.dir, { "heatpipe.toml": '[base]\ninstall = "sleep 4032"\n' });
  const r = await s.l.start(s.dir, "echo ran", { args: ["--max", "0.0005h"] }); // (1.8 s)
  const end = await within(30_000, r.end());
  // First for the base, which has a limit of its own, and then for the run.
  expect(end).toMatchObject({ code: 125, stderr: expect.stringContaining("the build was stopped after") });
  expect(end).toMatchObject({ stderr: expect.stringContaining("which is the time limit") });
  expect(await until(async () => (await host.sh(s.names()[0]!, "pgrep -fxc 'sleep 4032' || true")) === "0", 5000)).toBe(
    true,
  );
}, 100_000);

test.concurrent("a run from a sandbox with process numbers of its own isn't taken for dead, and ends with its command", async () => {
  const s = await cloudy(host, { saves: false, times: { here: 200 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
  const apart = ["unshare", "--user", "--map-current-user", "--pid", "--fork", "--mount-proc", "--kill-child"];
  const proc = Bun.spawn([...apart, process.execPath, cli, "run", "--", "sleep", "4033"], {
    ...{ cwd: s.dir, env: s.l.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  });
  const [name] = s.names();
  const sleepers = () => host.sh(name!, "pgrep -fxc 'sleep 4033' || true");
  expect(await until(async () => (await sleepers()) === "1")).toBe(true);
  await Bun.sleep(1500); // (three rounds of looking for runs that were left)
  expect([await sleepers(), s.l.db().openRuns().length]).toEqual(["1", 1]);
  proc.kill("SIGKILL");
  expect(await until(async () => (await sleepers()) === "0", 5000)).toBe(true);
}, 100_000);

test.concurrent("nor when the daemon starts again and the machine takes long to answer", async () => {
  const s = await cloudy(host, { saves: false, times: { here: 200, back: 500 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  const [name] = s.names();
  const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
  const apart = ["unshare", "--user", "--map-current-user", "--pid", "--fork", "--mount-proc", "--kill-child"];
  const proc = Bun.spawn([...apart, process.execPath, cli, "run", "--", "sh", "-c", "echo up; sleep 6; echo end"], {
    ...{ cwd: s.dir, env: s.l.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  });
  expect(await until(() => s.l.db().openRuns().length === 1)).toBe(true);
  await Bun.sleep(500);
  await host.sh(name!, "pkill -STOP -x sshd");
  process.kill(s.l.daemon()!, "SIGKILL");
  await Bun.sleep(3000);
  await host.sh(name!, "pkill -CONT -x sshd");
  expect([await new Response(proc.stdout).text(), await proc.exited]).toEqual(["up\nend\n", 0]);
}, 100_000);

test.concurrent("a new token is used without waiting for the daemon to end", async () => {
  const s = await cloudy(host, { token: "dop_v1_nonsense" });
  expect((await s.l.heatpipe(s.dir, ["run", "--", "true"])).stderr).toContain("heatpipe init");
  await token(s, "work");
  expect(await s.l.heatpipe(s.dir, ["run", "--", "echo", "ran"])).toMatchObject({ code: 0, stdout: "ran\n" });
}, 100_000);
