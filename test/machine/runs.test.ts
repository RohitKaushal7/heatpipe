import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { type Link, LinkLostError, openLink, openProject, type ProjectLink } from "../../src/laptop/link.ts";
import { ownKey } from "../../src/laptop/make.ts";
import { packRun, type RunOn } from "../../src/laptop/run.ts";
import { takeSnapshot } from "../../src/laptop/snapshot.ts";
import { installRunner, openTunnel } from "../../src/laptop/tunnel.ts";
import { fresh } from "../../src/laptop/userdata.ts";
import type { ToLaptop } from "../../src/shared/protocol.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { tempDir } from "../fixtures.ts";
import { dockerDroplets, UBUNTU_READY } from "./droplets.ts";
import { link, type Machine, newProject, startMachine } from "./machine.ts";

let m: Machine;
let host: DropletHost;
let stateRoot: string;
beforeAll(async () => {
  [m, host, stateRoot] = await Promise.all([startMachine(), dockerDroplets(), tempDir()]);
}, 300_000);
afterAll(() => host?.removeAll());

const HOUR = 3_600_000;
let ids = 0;
const newId = () => `${process.pid.toString(16)}${(++ids).toString(16).padStart(3, "0")}`.slice(-8);

/** Starts a run and leaves the talking to the test. */
async function start(l: ProjectLink, argv: string[], o: Partial<RunOn> = {}) {
  const snapshot = await takeSnapshot(await tempDir({ "a.txt": "a\n" }), { stateRoot });
  const r = { snapshot, withs: [], argv, env: {}, out: [], spec: null, depsKey: null, maxMs: HOUR, ...o };
  const { req, body } = await packRun(r, l.hello.have);
  const id = newId();
  await l.wire.send({ t: "run", id, req }, body);
  return { id, dir: `/var/lib/heatpipe/runs/${id}`, root: snapshot.root };
}
/** Until the other side has gone. */
async function gone(l: Link) {
  for await (const _ of l.frames);
}
/** What comes until a message of this kind, with the output put together and the bytes it took. */
async function until(l: Link, last: ToLaptop["t"]) {
  let text = "";
  let bytes = 0;
  for (;;) {
    const { value, done } = await l.frames.next();
    if (done) throw new Error(`the link ended before "${last}"; so far: ${text.slice(0, 200)}`);
    bytes += value.bytes;
    if (value.msg.t === "out") text += Buffer.from(value.body).toString();
    if (value.msg.t === last || value.msg.t === "error") return { msg: value.msg, text, bytes };
  }
}
const sleepers = (n: number) => m.sh(`pgrep -fxc 'sleep ${n}' || true`);
const wait = async (what: () => Promise<string>, want: string) => {
  for (let i = 0; i < 60 && (await what()) !== want; i++) await Bun.sleep(50);
  expect(await what()).toBe(want);
};

test("a run goes on when its connection closes, and stops when it is cancelled", async () => {
  const project = newProject();
  const first = await link(m, project);
  const run = await start(first, ["sleep", "4011"]);
  await wait(() => sleepers(4011), "1");
  first.close();
  await first.wire.closed;
  await Bun.sleep(500);
  expect(await sleepers(4011)).toBe("1");
  const second = await link(m, newProject()); // (any connection may say so: the daemon's has no project)
  await second.wire.send({ t: "cancel", id: run.id });
  await wait(() => sleepers(4011), "0");
  await wait(() => m.sh(`ls -d ${run.dir} 2>/dev/null | wc -l; grep -c ${run.dir} /proc/mounts || true`), "0\n0");
  await second.wire.send({ t: "cancel", id: run.id }); // (again is no harm)
  second.close();
});

test("a run cancelled before its command has started never starts it", async () => {
  const l = await link(m, newProject());
  const run = await start(l, ["sleep", "4012"]);
  await l.wire.send({ t: "cancel", id: run.id });
  await Bun.sleep(700);
  expect(await sleepers(4012)).toBe("0");
  expect(await m.sh(`ls -d ${run.dir} 2>/dev/null | wc -l`)).toBe("0");
  l.close();
});

test("another connection picks a run up where the last one got to", async () => {
  const project = newProject();
  const first = await link(m, project);
  const cmd = "for i in $(seq 1 40); do echo line $i; sleep 0.03; done; exit 3";
  const run = await start(first, ["sh", "-c", cmd]);
  let text = "";
  let from = 0;
  for (; !text.includes("line 5\n"); ) {
    const { value } = await first.frames.next();
    from += value!.bytes;
    if (value!.msg.t === "out") text += Buffer.from(value!.body).toString();
  }
  first.close();
  const second = await link(m, project);
  await second.wire.send({ t: "attach", id: run.id, from });
  expect((await second.frames.next()).value!.msg).toEqual({ t: "attached", stdin: 0 });
  const rest = await until(second, "exit");
  expect(rest.msg).toMatchObject({ t: "exit", code: 3 });
  expect(text + rest.text).toBe(Array.from({ length: 40 }, (_, i) => `line ${i + 1}\n`).join(""));
  await second.wire.send({ t: "done" });
  second.close();
});

test("the result is there until the laptop is done with it, then everything goes", async () => {
  const l = await link(m, newProject());
  const run = await start(l, ["sh", "-c", "echo made > /tmp/made; echo said"], { out: ["/tmp/made"] });
  expect((await until(l, "exit")).text).toBe("said\n");
  l.close();
  await l.wire.closed;
  const again = await link(m, newProject());
  await again.wire.send({ t: "attach", id: run.id, from: 0 });
  expect((await until(again, "exit")).text).toBe("said\n");
  for (let i = 0; i < 2; i++) {
    await again.wire.send({ t: "fetch", skip: [] }); // (asked for again after a loss, it comes again)
    const { value } = await again.frames.next();
    expect([value!.msg, Buffer.from(value!.body).toString()]).toEqual([
      expect.objectContaining({ t: "file", path: "/tmp/made", kind: "file" }),
      "made\n",
    ]);
    expect((await again.frames.next()).value!.msg).toEqual({ t: "sent" });
  }
  await again.wire.send({ t: "fetch", skip: ["/tmp/made"] });
  expect((await again.frames.next()).value!.msg).toEqual({ t: "sent" });
  await again.wire.send({ t: "done" });
  await wait(() => m.sh(`ls -d ${run.dir} 2>/dev/null | wc -l; grep -c ${run.dir} /proc/mounts || true`), "0\n0");
  await again.wire.send({ t: "attach", id: run.id, from: 0 });
  expect((await again.frames.next()).value!.msg).toMatchObject({ t: "unknown", id: run.id });
  again.close();
});

test("a killed runner comes back by itself, has cleared what its runs left, and doesn't know them any more", async () => {
  const project = newProject();
  const first = await link(m, project);
  const run = await start(first, ["sleep", "4033"]);
  await wait(() => sleepers(4033), "1");
  await m.sh("systemctl kill -s KILL heatpipe-runner");
  await gone(first);
  const second = await link(m, project);
  await wait(() => sleepers(4033), "0");
  await second.wire.send({ t: "attach", id: run.id, from: 0 });
  expect((await second.frames.next()).value!.msg).toMatchObject({ t: "unknown", id: run.id });
  await wait(
    () => m.sh("ls /var/lib/heatpipe/runs | wc -l; grep -c /var/lib/heatpipe/runs /proc/mounts || true"),
    "0\n0",
  );
  second.close();
});

test("a run that takes longer than it may is stopped, and the reason is told", async () => {
  const l = await link(m, newProject());
  await start(l, ["sh", "-c", "echo before; sleep 4044"], { maxMs: 700 });
  const { msg, text } = await until(l, "exit");
  expect(text).toStartWith("before\n");
  expect(msg).toMatchObject({ t: "error", code: "time" });
  expect((msg as { message: string }).message).toContain("--max");
  await wait(() => sleepers(4044), "0");
  await l.wire.send({ t: "done" });
  l.close();
});

test("two runs with one name are refused, and the first goes on", async () => {
  const l = await link(m, newProject());
  const run = await start(l, ["sh", "-c", "sleep 0.5; echo mine"]);
  const other = await link(m, newProject());
  const snapshot = await takeSnapshot(await tempDir(), { stateRoot });
  const r = { snapshot, withs: [], argv: ["true"], env: {}, out: [], spec: null, depsKey: null, maxMs: HOUR };
  const { req, body } = await packRun(r, other.hello.have);
  await other.wire.send({ t: "run", id: run.id, req }, body);
  expect((await until(other, "exit")).msg).toMatchObject({ t: "error", code: "internal" });
  expect((await until(l, "exit")).text).toBe("mine\n");
  await l.wire.send({ t: "done" });
  for (const x of [l, other]) x.close();
});

test("the kernel would take a command before the runner when memory runs out", async () => {
  const l = await link(m, newProject());
  await start(l, ["cat", "/proc/self/oom_score_adj"]);
  expect((await until(l, "exit")).text).toBe("0\n");
  expect(await m.sh("cat /proc/$(systemctl show -p MainPID --value heatpipe-runner)/oom_score_adj")).toBe("-900");
  await l.wire.send({ t: "done" });
  l.close();
});

test("a full disk ends the run with an error that says so, and the machine is fine afterwards", async () => {
  const key = await ownKey(await tempDir());
  const { hostKey, userData } = await fresh();
  const name = "heatpipe-fuller";
  const tags = ["heatpipe", "heatpipe-12345678"];
  const { address } = await host.create({ name, tags, image: UBUNTU_READY, userData, key: key.public });
  for (let i = 0; i < 100 && !(await host.sh(name, "systemctl is-active ssh || true")).startsWith("active"); i++)
    await Bun.sleep(100);
  await host.sh(name, "mount -t tmpfs -o size=64m tmpfs /var/lib/heatpipe");
  const target = { address, hostKey, keyFile: key.file, name };
  await installRunner(target);
  const at = path.join(await tempDir(), "s");
  const tunnel = await openTunnel(target, at);
  const open = async () => {
    for (let i = 0; ; i++)
      try {
        return await openProject(at, newProject());
      } catch (e) {
        if (!(e instanceof LinkLostError) || i > 50) throw e;
        await Bun.sleep(100);
      }
  };
  const first = await open();
  const run = await start(first, ["sh", "-c", "head -c 300000000 /dev/zero; echo never"]);
  first.close(); // (nobody takes the output away)
  await Bun.sleep(1000);
  const again = await openLink(at); // (which needs nothing from the full disk)
  await again.wire.send({ t: "attach", id: run.id, from: 0 });
  const { msg } = await until(again, "exit");
  expect(msg).toMatchObject({ t: "error", code: "disk" });
  expect((msg as { message: string }).message).toContain("disk is full");
  await again.wire.send({ t: "done" });
  again.close();
  for (let i = 0; i < 50 && (await host.sh(name, `ls -d ${run.dir} 2>/dev/null | wc -l`)) !== "0"; i++)
    await Bun.sleep(100);
  const second = await open();
  await start(second, ["echo", "works again"]);
  expect((await until(second, "exit")).text).toBe("works again\n");
  second.close();
  tunnel.close();
}, 30_000);
