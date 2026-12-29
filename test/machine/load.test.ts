import { beforeAll, expect, test } from "bun:test";
import { openLink } from "../../src/laptop/link.ts";
import { packRun, type RunOn } from "../../src/laptop/run.ts";
import { takeSnapshot } from "../../src/laptop/snapshot.ts";
import type { BaseSpec, ToLaptop, Use } from "../../src/shared/protocol.ts";
import { tempDir } from "../fixtures.ts";
import { link, type Machine, newProject, startMachine, tunnel } from "./machine.ts";

let m: Machine;
let bare: Machine;
let stateRoot: string;
beforeAll(async () => {
  m = await startMachine();
  bare = await startMachine("bare"); // (not at once: the first clears away what its name begins)
  stateRoot = await tempDir();
}, 300_000);

let ids = 0;
/** Starts a run and gives what it needs to be watched. */
async function start(on: Machine, argv: string[], o: Partial<RunOn> = {}) {
  const l = await link(on, newProject());
  const snapshot = await takeSnapshot(await tempDir({ "a.txt": "a\n" }), { stateRoot });
  const r = { snapshot, withs: [], argv, env: {}, out: [], spec: null, depsKey: null, maxMs: 3_600_000, ...o };
  const { req, body } = await packRun(r, l.hello.have);
  const id = `${process.pid.toString(16)}${(++ids).toString(16).padStart(3, "0")}`.slice(-8);
  await l.wire.send({ t: "run", id, req }, body);
  let text = "";
  const exit = (async () => {
    for await (const { msg, body } of l.frames) {
      if (msg.t === "out") text += Buffer.from(body).toString();
      if (msg.t === "error") throw new Error(msg.message);
      if (msg.t === "exit") return msg;
    }
    throw new Error("the link ended before the run");
  })();
  exit.catch(() => {});
  return { id, l, exit, text: () => text };
}
/** What the machine says it is doing. */
async function use(on: Machine): Promise<Use> {
  const l = await openLink((await tunnel(on)).socket);
  await l.wire.send({ t: "how" });
  const { value } = await l.frames.next();
  l.close();
  return (value!.msg as Extract<ToLaptop, { t: "use" }>).use;
}
const groups = (on: Machine) => on.sh("ls /sys/fs/cgroup/system.slice/heatpipe-runner.service | grep -c ^run- || true");
const until = async (what: () => Promise<unknown>, want: unknown, ms = 2000) => {
  for (const end = Date.now() + ms; Date.now() < end && (await what()) !== want; ) await Bun.sleep(50);
  expect(await what()).toBe(want);
};

const COUNT = "i=0; while [ \\$i -lt 200000 ]; do i=\\$((i+1)); done";
const MANY = `for i in 1 2 3 4 5 6; do sh -c "${COUNT}"; done`;
/** What the shell's `times` says its children used, in ms: the second line, as 0m1.250000s 0m0.010000s. */
const byTimes = (text: string) =>
  [
    ...text
      .trim()
      .split("\n")
      .at(-1)!
      .matchAll(/(\d+)m([\d.]+)s/g),
  ].reduce((sum, [, min, s]) => sum + (Number(min) * 60 + Number(s)) * 1000, 0);

test("a run's CPU counts what its children did, and the install before the command", async () => {
  const r = await start(m, ["sh", "-c", `${MANY}; times`]);
  const exit = await r.exit;
  const inside = byTimes(r.text());
  expect(inside).toBeGreaterThan(100);
  expect(exit.cpuMs! / inside).toBeGreaterThan(0.9);
  expect(exit.cpuMs! - inside).toBeLessThan(inside * 0.25 + 150); // (150 ms: what enters the folder first)

  const spec: BaseSpec = { install: MANY, packages: [], kept: [], deps: [] };
  const installed = await (await start(m, ["true"], { spec, depsKey: "x" })).exit;
  expect(installed.cpuMs!).toBeGreaterThan(inside * 0.6);
}, 30_000);

test("a run says how much memory it has while it goes on, and at the end the most it had", async () => {
  const fill = "const b = Buffer.alloc(200 * 1024 * 1024, 1); console.log('full'); setTimeout(() => b.length, 3500)";
  const r = await start(m, ["bun", "-e", fill]);
  for (let i = 0; i < 100 && !r.text().includes("full"); i++) await Bun.sleep(50);
  await Bun.sleep(1500);
  const { load } = (await use(m)).runs.find((x) => x.id === r.id)!;
  const { ram } = await r.exit;
  const mb = (n: number) => n / 1024 / 1024;
  for (const n of [load!.ram, ram!]) {
    expect(mb(n)).toBeGreaterThan(200);
    expect(mb(n)).toBeLessThan(300);
  }
}, 30_000);

test("every core of the machine is there, and its memory", async () => {
  await until(async () => (await use(m)).load !== undefined, true, 5000);
  const { load } = await use(m);
  expect(load!.cores.length).toBe(Number(await m.sh("grep -c ^cpu[0-9] /proc/stat")));
  expect(load!.ramOf).toBe(Number(await m.sh("awk '/^MemTotal/ { print $2 * 1024 }' /proc/meminfo")));
  expect(load!.ram).toBeGreaterThan(0);
  expect(load!.recent.length).toBeGreaterThan(0);
});

test("nothing of a run's cgroup is left when it is over, was cancelled, or the runner was killed", async () => {
  const over = await start(m, ["true"]);
  await over.exit;
  await until(() => groups(m), "0");

  const cancelled = await start(m, ["sleep", "4021"]);
  await until(() => groups(m), "1");
  await cancelled.l.wire.send({ t: "cancel", id: cancelled.id });
  await until(() => groups(m), "0");

  await start(m, ["sleep", "4022"]);
  await until(() => groups(m), "1");
  await m.sh("systemctl kill -s KILL --kill-whom=main heatpipe-runner");
  await until(() => groups(m), "0", 5000);
  expect(await m.sh("pgrep -fxc 'sleep 4022' || true")).toBe("0");
}, 30_000);

test("a machine without cgroups runs commands all the same", async () => {
  await tunnel(bare);
  await bare.sh(`d=/etc/systemd/system/heatpipe-runner.service.d; mkdir -p $d
    printf '[Service]\\nReadOnlyPaths=/sys/fs/cgroup\\n' > $d/bare.conf
    systemctl daemon-reload; systemctl restart heatpipe-runner`);
  const r = await start(bare, ["sh", "-c", "cat a.txt; echo 'no problem' >&2; exit 3"]);
  const exit = await r.exit;
  expect(exit).toMatchObject({ code: 3, signal: null });
  expect(exit.cpuMs).toBeUndefined();
  expect(r.text()).toContain("a\n");
  expect(r.text()).toContain("no problem\n");
  expect(await groups(bare)).toBe("0");
}, 30_000);
