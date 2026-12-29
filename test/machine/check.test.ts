import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DropletHost, FakeMachine } from "../cloud/fake.ts";
import { tempDir } from "../fixtures.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  await closeCloudy();
  await host?.removeAll();
});
/** One minute in the configuration is a second here, and the check is half a second more patient. */
const FAST = { minute: 1000, here: 200, grace: 500, unanswered: 1500 };
const until = async (what: () => boolean, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end && !what(); ) await Bun.sleep(50);
  return what();
};
const pauseDaemon = (s: Cloudy) => process.kill(s.l.daemon()!, "SIGSTOP");

test.concurrent("the daemon hangs and the machine is idle: the check deletes it", async () => {
  const s = await cloudy(host, { more: "idle_minutes = 3\n", times: FAST });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  pauseDaemon(s);
  expect((await s.l.heatpipe(s.dir, ["check"])).stdout).toBe("");
  expect(s.names().length).toBe(1);
  await Bun.sleep(3800);
  const r = await s.l.heatpipe(s.dir, ["check"]);
  expect([r.code, r.stdout]).toEqual([0, expect.stringContaining("heatpipe-")]);
  expect(s.names()).toEqual([]);
}, 60_000);

test.concurrent("the daemon hangs during a run: the check leaves the machine, and the run ends as it should", async () => {
  const s = await cloudy(host, { more: "idle_minutes = 1\n", times: { ...FAST, answer: 600 } });
  const r = await s.l.start(s.dir, "echo up; sleep 5; echo done; exit 6");
  await r.until("up");
  const daemon = s.l.daemon()!;
  pauseDaemon(s);
  await Bun.sleep(2500);
  expect((await s.l.heatpipe(s.dir, ["check"])).stdout).toBe("");
  expect(s.names().length).toBe(1);
  process.kill(daemon, "SIGCONT");
  expect(await r.end()).toMatchObject({ code: 6, stdout: "up\ndone\n" });
}, 60_000);

test.concurrent("a machine the cloud denies, which lets us in while its runner is down, stays in the record", async () => {
  const s = await cloudy(host, { saves: false, times: { ...FAST, unknown: 500 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  pauseDaemon(s);
  const [[id, machine]] = [...s.fake.machines] as [[string, FakeMachine]];
  await host.sh(machine.name, "systemctl stop heatpipe-runner");
  s.fake.machines.delete(id);
  await Bun.sleep(2000); // (one just made is given longer)
  const r = await s.l.heatpipe(s.dir, ["check"]);
  expect(r.stdout).toContain(`${machine.name} can't be managed`);
  expect(s.l.db().machine(machine.name)).not.toBeNull();
  s.fake.machines.set(id, machine);
}, 60_000);

test.concurrent("stopped as systemd does it, the daemon deletes a machine nobody uses", async () => {
  const s = await cloudy(host, { times: { here: 200 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  await Bun.sleep(500);
  process.kill(s.l.daemon()!, "SIGTERM");
  expect(await until(() => s.names().length === 0, 5000)).toBe(true);
}, 60_000);

test.concurrent("and leaves one that is in use, which the next daemon takes over", async () => {
  const s = await cloudy(host, { times: { here: 200 } });
  const r = await s.l.start(s.dir, "echo up; sleep 2; echo done");
  await r.until("up");
  process.kill(s.l.daemon()!, "SIGTERM");
  expect(await r.end()).toMatchObject({ code: 0, stdout: "up\ndone\n" });
  expect(s.names().length).toBe(1);
}, 60_000);

test.concurrent("the laptop goes to sleep: the delete of an idle machine is on its way in 100 ms", async () => {
  // Stand-ins for the system's own programs: a signal comes when a file appears.
  const bin = await tempDir();
  const go = path.join(bin, "go");
  const say = "/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)";
  await writeFile(`${bin}/gdbus`, `#!/bin/sh\nwhile [ ! -e ${go} ]; do sleep 0.01; done\necho "${say}"\nsleep 60\n`);
  await writeFile(`${bin}/systemd-inhibit`, "#!/bin/sh\ncat >/dev/null\n");
  for (const f of ["gdbus", "systemd-inhibit"]) await chmod(`${bin}/${f}`, 0o755);
  const s = await cloudy(host, { times: { here: 200 }, env: { PATH: `${bin}:${process.env.PATH}` } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  await Bun.sleep(700);
  let at = 0;
  s.fake.hooks.before = (call) => {
    if (call.startsWith("DELETE")) at ||= Date.now();
  };
  s.fake.calls.length = 0;
  const start = Date.now();
  await writeFile(go, "");
  expect(await until(() => at > 0, 5000)).toBe(true);
  expect(at - start).toBeLessThan(100);
  expect(s.fake.calls[0]).toStartWith("DELETE"); // (no question before it)
}, 60_000);
