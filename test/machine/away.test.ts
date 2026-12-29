import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Link, LinkLostError, openLink, openProject, type ProjectLink } from "../../src/laptop/link.ts";
import { packRun, type RunOn } from "../../src/laptop/run.ts";
import { takeSnapshot } from "../../src/laptop/snapshot.ts";
import type { ToMachine, Use } from "../../src/shared/protocol.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { sh, tempDir, tempRepo } from "../fixtures.ts";
import { dockerDroplets, droplet } from "./droplets.ts";
import { link, type Machine, newProject, startMachine, tunnel } from "./machine.ts";

let host: DropletHost;
let hand: Machine;
let stateRoot: string;
beforeAll(async () => {
  [host, hand, stateRoot] = await Promise.all([dockerDroplets(), startMachine(), tempDir()]);
}, 300_000);
afterAll(() => host?.removeAll());

let ids = 0;
async function start(l: ProjectLink, argv: string[], o: Partial<RunOn> = {}) {
  const snapshot = await takeSnapshot(await tempDir({ "a.txt": "a\n" }), { stateRoot });
  const r = { snapshot, withs: [], argv, env: {}, out: [], spec: null, depsKey: null, maxMs: 3_600_000, ...o };
  const { req, body } = await packRun(r, l.hello.have);
  const id = `aa${process.pid.toString(16)}${++ids}`.slice(-10);
  await l.wire.send({ t: "run", id, req }, body);
  return id;
}
async function hear(l: Link, kind: string) {
  for (;;) {
    const { value, done } = await l.frames.next(); // (leaving a for-await loop would end the frames for good)
    if (done) return null;
    if (value.msg.t === kind || value.msg.t === "error") return value.msg;
  }
}
/** The daemon's connection. */
async function daemon(socket: string, o: Partial<Extract<ToMachine, { t: "here" }>> = {}) {
  const l = await openLink(socket);
  return {
    ...l,
    async use(more: typeof o = {}): Promise<Use> {
      const word = { idle: 600_000, lost: 3_600_000, watcher: false, busy: false, closing: false };
      await l.wire.send({ t: "here", ...word, ...o, ...more });
      const msg = await hear(l, "use");
      if (msg?.t !== "use") throw new Error(`no answer: ${JSON.stringify(msg)}`);
      return msg.use;
    },
    async close_(): Promise<boolean> {
      await l.wire.send({ t: "close" });
      const msg = await hear(l, "closed");
      return msg?.t === "closed" && msg.ok;
    },
  };
}
const patiently = async <T>(what: () => Promise<T>): Promise<T> => {
  for (let i = 0; ; i++)
    try {
      return await what();
    } catch (e) {
      if (!(e instanceof LinkLostError) || i > 50) throw e;
      await Bun.sleep(100);
    }
};

test("an install, a command and a result on its way back are use, and the idle time counts from their end", async () => {
  const { socket } = await tunnel(hand);
  const d = await patiently(() => daemon(socket));
  await d.use();
  const l = await link(hand, newProject());
  expect((await d.use()).inUse).toBe(false); // (only asking what is there is none)
  const install = { install: "sleep 0.6", packages: [], kept: [], deps: [] };
  const id = await start(l, ["sleep", "0.3"], { spec: install, depsKey: "x" });
  await Bun.sleep(200);
  expect(await d.use()).toMatchObject({ inUse: true, idleFor: 0, runs: [{ id, state: "running" }] });
  expect((await hear(l, "exit"))?.t).toBe("exit");
  expect(await d.use()).toMatchObject({ inUse: true, idleFor: 0, runs: [{ id, state: "waiting" }] });
  await l.wire.send({ t: "done" });
  await Bun.sleep(400);
  const after = await d.use();
  expect(after).toMatchObject({ inUse: false, runs: [] });
  expect(after.idleFor).toBeGreaterThan(300);
  expect(after.idleFor).toBeLessThan(3000);
  // What the daemon knows of counts too: a command that is still sending.
  await d.use({ busy: true });
  expect((await d.use()).idleFor).toBeLessThan(200);
  for (const x of [d, l]) x.close();
});

test("the machine shows that its runner lives", async () => {
  await tunnel(hand);
  const age = Number(await hand.sh("echo $(( $(date +%s) - $(stat -c %Y /run/heatpipe/alive) ))"));
  expect(age).toBeLessThan(65);
});

test("close is agreed to only when nothing is in use, and then a new command is sent away", async () => {
  const { socket } = await tunnel(hand);
  const d = await patiently(() => daemon(socket));
  const l = await link(hand, newProject());
  await start(l, ["sleep", "0.5"]);
  await hear(l, "started"); // (what is said on two connections can arrive the other way round)
  expect(await d.close_()).toBe(false);
  await hear(l, "exit");
  expect(await d.close_()).toBe(false); // (the result is still wanted)
  await l.wire.send({ t: "done" });
  await Bun.sleep(100);
  expect(await d.close_()).toBe(true);
  await expect(openProject(socket, newProject())).rejects.toThrow("shutting down");
  const late = await openLink(socket);
  await late.wire.send({ t: "attach", id: "ffffff", from: 0 });
  expect((await hear(late, "unknown"))?.t).toBe("unknown"); // (asking after a run is still fine)
  await d.wire.send({ t: "reopen" });
  (await openProject(socket, newProject())).close();
  for (const x of [d, l, late]) x.close();
});

test("a closed machine opens again when the daemon doesn't mean to delete it, or when nothing comes of it", async () => {
  const { socket } = await (await droplet(host)).tunnel({ closed: 1500 });
  const d = await patiently(() => daemon(socket));
  const isOpen = async () => {
    const l = await openProject(socket, newProject()).catch(() => null);
    l?.close();
    return l !== null;
  };
  // The daemon says every few seconds what it means to do. A new one doesn't know that the last had closed it.
  expect(await d.close_()).toBe(true);
  await d.use({ closing: true });
  expect(await isOpen()).toBe(false);
  await d.use({ closing: false });
  expect(await isOpen()).toBe(true);
  // Closed by the check, the daemon's word is none on the matter.
  await d.wire.send({ t: "close", check: true });
  expect(await hear(d, "closed")).toMatchObject({ ok: true });
  await d.use({ closing: false });
  expect(await isOpen()).toBe(false);
  await Bun.sleep(1800);
  expect(await isOpen()).toBe(true);
  d.close();
});

test("a run that arrives together with close gets one of two answers, and never silence", async () => {
  const { socket } = await tunnel(hand);
  const d = await patiently(() => daemon(socket));
  const count = { agreed: 0, refused: 0 };
  for (let i = 0; i < 60; i++) {
    const l = await patiently(() => openProject(socket, newProject()));
    const both = [() => start(l, ["true"]), () => d.wire.send({ t: "close" })];
    if (i % 2) both.reverse();
    await Promise.all(both.map((f) => f()));
    const [closed, ran] = await Promise.all([hear(d, "closed"), hear(l, "exit")]);
    const agreed = closed?.t === "closed" && closed.ok;
    count[agreed ? "agreed" : "refused"]++;
    expect(ran?.t).toBe(agreed ? "error" : "exit");
    if (ran?.t === "error") expect(ran.code).toBe("closing");
    await l.wire.send({ t: "done" });
    await d.wire.send({ t: "reopen" });
    l.close();
  }
  expect(count.agreed + count.refused).toBe(60);
  d.close();
}, 30_000);

test("a base being built is no use, but nothing is closed under it", async () => {
  const repo = await tempRepo({ "a.txt": "a\n" });
  const { requestBase } = await import("../../src/laptop/base.ts");
  const d = await patiently(async () => daemon((await tunnel(hand)).socket));
  const project = newProject();
  const l = await link(hand, project);
  const spec = { install: "sleep 1", packages: [], kept: [], deps: [] };
  const commit = sh(repo, "git", "rev-parse", "HEAD");
  const building = requestBase(l, { gitDir: `${repo}/.git`, commit, spec }, () => {});
  await Bun.sleep(400);
  expect(await d.use()).toMatchObject({ inUse: false, building: true });
  expect(await d.close_()).toBe(false);
  const info = await building;
  const after = await d.use();
  expect(after).toMatchObject({ building: false });
  expect(after.holds.bases[project.key]).toBe(info.id);
  for (const x of [d, l]) x.close();
});

test("a machine made by hand stays on whatever happens", async () => {
  const d = await patiently(async () => daemon((await tunnel(hand)).socket));
  await d.wire.send({ t: "off" });
  expect(await hear(d, "error")).toMatchObject({ t: "error" });
  await Bun.sleep(1000);
  expect(await hand.sh("echo still here")).toBe("still here");
  d.close();
});

// From here on machines of the cloud's, each with a clock that runs fast.

test.concurrent("the laptop is gone and nothing goes on: it switches itself off after the idle time", async () => {
  const box = await droplet(host);
  const t = await box.tunnel({ silent: 400 });
  const d = await patiently(() => daemon(t.socket, { idle: 2000, lost: 60_000, watcher: true }));
  await d.use();
  const start = Date.now();
  t.close();
  expect(await box.isOff(8000)).toBe(true);
  expect(Date.now() - start).toBeGreaterThan(1500);
}, 30_000);

test.concurrent("with a watcher, a result nobody fetches is held until its hour is over", async () => {
  const box = await droplet(host);
  const t = await box.tunnel({ silent: 400 });
  const d = await patiently(() => daemon(t.socket, { idle: 300, lost: 3500, watcher: true }));
  const l = await patiently(() => openProject(t.socket, newProject()));
  await start(l, ["echo", "done"]);
  await hear(l, "exit");
  await d.use();
  t.close();
  expect(await box.isOff(2000)).toBe(false);
  expect(await box.isOff(6000)).toBe(true);
}, 30_000);

test.concurrent("without one, its commands are stopped after the hour and it stays on with what they said", async () => {
  const box = await droplet(host);
  const t = await box.tunnel({ silent: 400 });
  const d = await patiently(() => daemon(t.socket, { idle: 300, lost: 1500, watcher: false }));
  const project = newProject();
  const l = await patiently(() => openProject(t.socket, project));
  const id = await start(l, ["sh", "-c", "echo so far; sleep 4077"]);
  await d.use();
  t.close();
  for (let i = 0; i < 80 && (await box.sh("pgrep -fxc 'sleep 4077' || true")) !== "0"; i++) await Bun.sleep(100);
  expect(await box.isOff(1500)).toBe(false);
  const again = await box.tunnel({ silent: 400 });
  const back = await openLink(again.socket);
  await back.wire.send({ t: "attach", id, from: 0 });
  let text = "";
  for await (const { msg, body } of back.frames) {
    if (msg.t === "out") text += Buffer.from(body).toString();
    if (msg.t !== "error") continue;
    expect(msg).toMatchObject({ code: "time" });
    expect(msg.message).toContain("laptop");
    break;
  }
  expect(text).toStartWith("so far\n");
  again.close();
}, 30_000);

test.concurrent("a result that nobody fetched for a day is dropped, and the machine is free again", async () => {
  const box = await droplet(host);
  const t = await box.tunnel({ forget: 1200 });
  const d = await patiently(() => daemon(t.socket));
  const l = await patiently(() => openProject(t.socket, newProject()));
  const id = await start(l, ["echo", "done"]);
  await hear(l, "exit");
  l.close();
  await Bun.sleep(500);
  expect(await d.use()).toMatchObject({ inUse: true, runs: [{ id, state: "waiting" }] });
  await Bun.sleep(1300);
  expect(await d.use()).toMatchObject({ inUse: false, runs: [] });
  expect(await box.sh("ls /var/lib/heatpipe/runs | wc -l")).toBe("0");
  t.close();
}, 30_000);

test.concurrent("asked to switch off, it does", async () => {
  const box = await droplet(host);
  const t = await box.tunnel();
  const d = await patiently(() => daemon(t.socket));
  await d.wire.send({ t: "off" });
  expect(await box.isOff()).toBe(true);
}, 30_000);

test.concurrent("a build that hangs holds nothing up for longer than it may take", async () => {
  const box = await droplet(host);
  const t = await box.tunnel({ building: 800 });
  const d = await patiently(() => daemon(t.socket));
  const repo = await tempRepo({ "a.txt": "a\n" });
  const { requestBase } = await import("../../src/laptop/base.ts");
  const l = await patiently(() => openProject(t.socket, newProject()));
  const spec = { install: "sleep 60", packages: [], kept: [], deps: [] };
  requestBase(l, { gitDir: `${repo}/.git`, commit: sh(repo, "git", "rev-parse", "HEAD"), spec }, () => {}).catch(
    () => {},
  );
  await Bun.sleep(300);
  expect((await d.use()).building).toBe(true);
  await Bun.sleep(700);
  expect((await d.use()).building).toBe(false);
  expect(await d.close_()).toBe(true);
  t.close();
}, 30_000);
