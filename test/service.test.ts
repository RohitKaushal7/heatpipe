import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir, readFile, utimes } from "node:fs/promises";
import path from "node:path";
import { checkOf, installService, isInstalled, removeService } from "../src/laptop/service.ts";
import { watchSleep } from "../src/laptop/sleep.ts";
import { standIns, tempDir } from "./fixtures.ts";

test("the services: written once, started, known, and removed", async () => {
  const dir = await tempDir();
  const calls = path.join(dir, "calls");
  const bin = await standIns({ systemctl: `echo "$@" >> ${calls}` });
  const o = { units: path.join(dir, "units"), systemctl: path.join(bin, "systemctl") };
  expect(isInstalled("/opt/heat pipe", o)).toBe(false);
  expect((await installService("/opt/heat pipe", o)).length).toBe(3);
  expect(isInstalled("/opt/heat pipe", o)).toBe(true);
  expect(isInstalled("/another/heatpipe", o)).toBe(false);
  expect((await readdir(o.units)).sort()).toEqual([
    "heatpipe-check.service",
    "heatpipe-check.timer",
    "heatpipe.service",
  ]);
  const unit = (name: string) => readFile(path.join(o.units, name), "utf8");
  expect(await unit("heatpipe.service")).toBe(`[Unit]
Description=heatpipe's daemon. A command starts it when it needs one, and it ends by itself

[Service]
ExecStart="/opt/heat pipe" daemon
KillMode=mixed
TimeoutStopSec=15
`);
  expect(await unit("heatpipe-check.service")).toBe(`[Unit]
Description=Delete heatpipe's machines that nobody uses, should its daemon have failed to

[Service]
Type=oneshot
ExecStart="/opt/heat pipe" check
TimeoutStartSec=10min
`);
  expect(await unit("heatpipe-check.timer")).toBe(`[Unit]
Description=Look every 15 minutes, and on waking, whether heatpipe left a machine behind

[Timer]
OnCalendar=*:0/15
Persistent=true

[Install]
WantedBy=timers.target
`);
  expect(await readFile(calls, "utf8")).toBe("--user daemon-reload\n--user enable --now heatpipe-check.timer\n");
  expect(await installService("/opt/heat pipe", o)).toEqual([]);
  expect((await readFile(calls, "utf8")).split("\n").length).toBe(3);
  await removeService(o);
  expect(await readdir(o.units)).toEqual([]);
  expect(isInstalled("/opt/heat pipe", o)).toBe(false);
});

test("without systemd nothing is installed, and that is no error", async () => {
  const o = { units: path.join(await tempDir(), "units"), systemctl: "/nowhere/systemctl" };
  expect(await installService("/opt/heatpipe", o)).toEqual([]);
  expect(isInstalled("/opt/heatpipe", o)).toBe(false);
});

const SIGNAL = "/org/freedesktop/login1: org.freedesktop.login1.Manager";
async function sleepy(script: string, leaving: () => Promise<void>) {
  const dir = await tempDir();
  const log = path.join(dir, "log");
  const bin = await standIns({
    gdbus: script,
    // Holds until its input ends, as `systemd-inhibit … cat` does.
    "systemd-inhibit": `echo "hold $*" >> ${log}; cat >/dev/null; echo released >> ${log}`,
  });
  const events: string[] = [];
  const watch = watchSleep(
    {
      async leaving() {
        events.push("leaving");
        await leaving();
      },
      back: () => void events.push("back"),
    },
    { gdbus: path.join(bin, "gdbus"), inhibit: path.join(bin, "systemd-inhibit") },
  );
  const read = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n");
  return { watch, events, log: read };
}

test("sleep: the laptop is held until the machine has had its delete, then let go, and held again after waking", async () => {
  let done = false;
  const s = await sleepy(
    `sleep 0.2; echo "Monitoring signals"; echo "${SIGNAL}.PrepareForSleep (true,)"; sleep 0.6; echo "${SIGNAL}.PrepareForSleep (false,)"; sleep 5`,
    async () => {
      await Bun.sleep(150);
      done = true;
    },
  );
  await Bun.sleep(100);
  expect(await s.log()).toEqual([expect.stringMatching(/^hold .*--what=sleep:shutdown.*--mode=delay/)]);
  await Bun.sleep(180);
  expect([s.events, done, (await s.log()).length]).toEqual([["leaving"], false, 1]);
  await Bun.sleep(250);
  expect([done, (await s.log())[1]]).toEqual([true, "released"]);
  await Bun.sleep(450);
  expect(s.events).toEqual(["leaving", "back"]);
  expect((await s.log()).length).toBe(3);
  s.watch.stop();
  await Bun.sleep(150);
  expect((await s.log()).at(-1)).toBe("released");
});

test("a delete that takes too long doesn't keep the laptop awake for more than 3 seconds", async () => {
  const s = await sleepy(`echo "${SIGNAL}.PrepareForShutdown (true,)"; sleep 9`, () => Bun.sleep(60_000));
  await Bun.sleep(2700);
  expect((await s.log()).length).toBe(1);
  await Bun.sleep(700);
  expect((await s.log())[1]).toBe("released");
  s.watch.stop();
});

test("however the daemon ends, also killed, nothing that listens for it stays behind", async () => {
  const dir = await tempDir();
  const bin = await standIns({ gdbus: `echo $$ > ${dir}/pid; exec sleep 30`, "systemd-inhibit": "cat >/dev/null" });
  const programs = { gdbus: path.join(bin, "gdbus"), inhibit: path.join(bin, "systemd-inhibit") };
  const module = path.resolve(import.meta.dir, "../src/laptop/sleep.ts");
  const program = `
    const { watchSleep } = await import(${JSON.stringify(module)});
    watchSleep({ leaving: async () => {}, back() {} }, ${JSON.stringify(programs)});
    setInterval(() => {}, 1000);`;
  const proc = Bun.spawn(["bun", "-e", program], { stdout: "ignore", stderr: "inherit" });
  const pid = async () => Number(await readFile(path.join(dir, "pid"), "utf8").catch(() => 0));
  for (let i = 0; i < 200 && !(await pid()); i++) await Bun.sleep(20);
  const listens = () => existsSync(`/proc/${listener}`);
  const listener = await pid();
  expect(listener).toBeGreaterThan(1);
  await Bun.sleep(300);
  expect(listens()).toBe(true); // (as long as the daemon is there)
  proc.kill("SIGKILL");
  await proc.exited;
  for (let i = 0; i < 50 && listens(); i++) await Bun.sleep(20);
  const isLeft = listens();
  if (isLeft) process.kill(listener, "SIGKILL");
  expect(isLeft).toBe(false);
}, 20_000);

test("other signals and a system without these programs are no matter", async () => {
  const s = await sleepy(
    `echo "${SIGNAL}.SessionNew ('3', '/x')"; echo "${SIGNAL}.PrepareForSleep (false,)"; sleep 5`,
    async () => {},
  );
  await Bun.sleep(200);
  expect(s.events).toEqual(["back"]);
  s.watch.stop();
  const none = watchSleep(
    { leaving: async () => {}, back() {} },
    { gdbus: "/nowhere/gdbus", inhibit: "/nowhere/inhibit" },
  );
  none.stop();
});

test("when the check last ran is what systemd noted, if there is a check and a note", async () => {
  const dir = await tempDir({ "stamps/stamp-heatpipe-check.timer": "" });
  const o = { units: path.join(dir, "units"), stamps: path.join(dir, "stamps"), systemctl: null };
  await utimes(path.join(o.stamps, "stamp-heatpipe-check.timer"), 1_800_000_000, 1_800_000_000);
  expect(checkOf(o)).toBeNull(); // (a note from before heatpipe was removed says nothing)
  await Bun.write(path.join(o.units, "heatpipe-check.timer"), "[Timer]\n");
  expect(checkOf(o)).toEqual({ at: 1_800_000_000_000 });
  expect(checkOf({ ...o, stamps: dir })).toEqual({ at: null });
});
