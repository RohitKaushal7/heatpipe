import { afterEach, beforeAll, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { processStart } from "../../src/laptop/process.ts";
import { tempDir, write } from "../fixtures.ts";
import { byHand, closeLaptops, type Laptop, laptop, repo } from "./laptop.ts";
import { type Machine, startMachine } from "./machine.ts";

let m: Machine;
beforeAll(async () => {
  m = await startMachine("daemon"); // (its own: a result that another file left would keep it in use)
}, 300_000);
afterEach(closeLaptops);

let unique = 5000 + Number(process.env.JEST_WORKER_ID ?? 1) * 100;
const sleepers = (n: number) => m.sh(`pgrep -fxc 'sleep ${n}' || true`);
const wait = async (what: () => Promise<string>, want: string, ms = 6000) => {
  for (const until = Date.now() + ms; Date.now() < until && (await what()) !== want; ) await Bun.sleep(50);
  expect(await what()).toBe(want);
};
const alive = (pid: number) => processStart(pid) !== null;

test("ten commands at once share one ssh connection, and the daemon stays for the next", async () => {
  const [l, dir] = [await laptop({ config: byHand(m) }), await repo()];
  const runs = await Promise.all(Array.from({ length: 10 }, (_, i) => l.heatpipe(dir, ["run", "--", "echo", `${i}`])));
  expect(runs.map((r) => [r.code, r.stdout, r.stderr])).toEqual(runs.map((_, i) => [0, `${i}\n`, ""]));
  expect(l.ssh().length).toBe(1);
  const [pid, ssh] = [l.daemon(), l.ssh()];
  expect((await l.heatpipe(dir, ["run", "--", "cat", "a.txt"])).stdout).toBe("a\n");
  expect([l.daemon(), l.ssh()]).toEqual([pid, ssh]);
});

test("the next command sees the edit, whatever the connection that waited for it knew", async () => {
  const [l, dir] = [await laptop({ config: byHand(m) }), await repo()];
  for (const text of ["one\n", "two\n", "three\n"]) {
    await write(dir, { "a.txt": text, "new.txt": text });
    expect((await l.heatpipe(dir, ["run", "--", "cat", "a.txt", "new.txt"])).stdout).toBe(text + text);
  }
});

test("kill -9 on a command stops its run", async () => {
  const [l, dir, n] = [await laptop({ config: byHand(m) }), await repo(), unique++];
  const r = await l.start(dir, `echo up; sleep ${n}`);
  await r.until("up");
  expect(await sleepers(n)).toBe("1");
  r.proc.kill("SIGKILL");
  await wait(() => sleepers(n), "0", 5000);
  await wait(async () => `${l.db().openRuns().length}`, "0");
});

test("kill -9 on the daemon: the command goes on, with a new daemon", async () => {
  const [l, dir] = [await laptop({ config: byHand(m) }), await repo()];
  const r = await l.start(dir, "echo up; for i in 1 2 3 4 5 6 7 8 9; do sleep 0.3; echo $i; done; exit 4");
  await r.until("2\n");
  const first = l.daemon()!;
  process.kill(first, "SIGKILL");
  const end = await r.end();
  expect([end.code, end.stdout]).toEqual([4, "up\n1\n2\n3\n4\n5\n6\n7\n8\n9\n"]);
  expect(l.daemon()).not.toBe(first);
  await wait(async () => `${l.ssh().length}`, "1"); // (the first one's went with it)
});

test("daemon and command both killed: the next daemon cancels the run", async () => {
  const [l, dir, n] = [await laptop({ config: byHand(m) }), await repo(), unique++];
  const r = await l.start(dir, `echo up; sleep ${n}`);
  await r.until("up");
  process.kill(l.daemon()!, "SIGKILL");
  r.proc.kill("SIGKILL");
  l.cut();
  await Bun.sleep(300);
  expect(await sleepers(n)).toBe("1"); // (nobody has told the machine)
  expect((await l.heatpipe(dir, ["run", "--", "true"])).code).toBe(0);
  await wait(() => sleepers(n), "0");
});

test("Ctrl-C while the connection is away ends the command here, and its run when the connection is back", async () => {
  const [l, dir, n] = [await laptop({ config: byHand(m) }), await repo(), unique++];
  const ssh = await Bun.file(m.sshConfig).text();
  await write(l.configDir, { ssh, "config.toml": byHand({ ...m, sshConfig: `${l.configDir}/ssh` }) });
  const r = await l.start(dir, `echo up; sleep ${n}`);
  await r.until("up");
  await write(l.configDir, { ssh: ssh.replace(/HostName \S+/, "HostName 127.0.0.1\n  Port 9") });
  l.cut();
  await Bun.sleep(300);
  r.proc.kill("SIGINT");
  expect((await r.end()).code).toBe(130);
  expect(await sleepers(n)).toBe("1");
  const load = () => Number(readFileSync(`/proc/${l.daemon()}/stat`, "utf8").split(" ")[13]);
  const before = load();
  await Bun.sleep(400);
  expect(load() - before).toBeLessThan(10); // (hundredths of a second: it waits, and doesn't spin)
  await write(l.configDir, { ssh });
  await wait(() => sleepers(n), "0", 9000);
});

test("without systemd and without a runtime folder it works, in a folder only this user can open", async () => {
  const dir = await repo();
  const l = await laptop({ config: byHand(m), env: { XDG_RUNTIME_DIR: "", DBUS_SESSION_BUS_ADDRESS: "" } });
  expect((await l.heatpipe(dir, ["run", "--", "echo", "hi"])).stdout).toBe("hi\n");
  expect(statSync(l.sockets).mode & 0o777).toBe(0o700);
  for (const f of readdirSync(l.sockets)) expect(path.join(l.sockets, f).length).toBeLessThanOrEqual(107);
});

test("a hung daemon is replaced", async () => {
  const [l, dir] = [await laptop({ config: byHand(m), times: { answer: 700 } }), await repo()];
  await l.heatpipe(dir, ["run", "--", "true"]);
  const first = l.daemon()!;
  process.kill(first, "SIGSTOP");
  expect((await l.heatpipe(dir, ["run", "--", "echo", "still works"])).stdout).toBe("still works\n");
  expect(l.daemon()).not.toBe(first);
  await wait(async () => `${alive(first)}`, "false");
});

test("a newer heatpipe: its command runs beside the old one's, and the daemon is a new one when both are over", async () => {
  const [l, dir] = [await laptop({ config: byHand(m), env: { HEATPIPE_VERSION: "1" } }), await repo()];
  const old = await l.start(dir, "echo up; sleep 2; echo old done");
  await old.until("up");
  const first = l.daemon();
  const newer = { HEATPIPE_VERSION: "2" };
  const next = await l.heatpipe(dir, ["run", "--", "echo", "new"], { env: newer });
  expect([next.code, next.stdout, next.stderr]).toEqual([0, "new\n", ""]);
  expect([old.said.out, l.daemon()]).toEqual(["up\n", first]);
  expect((await old.end()).stdout).toBe("up\nold done\n");
  await wait(async () => `${alive(first!)}`, "false");
  expect((await l.heatpipe(dir, ["run", "--", "echo", "again"], { env: newer })).stdout).toBe("again\n");
  expect(l.daemon()).not.toBe(first);
});

test("one that says other things waits for the old one's run and says for which, then has a daemon of its own", async () => {
  const [l, dir] = [await laptop({ config: byHand(m), env: { HEATPIPE_VERSION: "1" } }), await repo()];
  const old = await l.start(dir, "echo up; sleep 1.5; echo old done");
  await old.until("up");
  const first = l.daemon();
  const next = await l.start(dir, "echo new", { env: { HEATPIPE_VERSION: "2", HEATPIPE_SPEAKS: "99" } });
  await next.until("Waiting for it to finish", "err");
  expect(next.said.err).toContain("sleep 1.5");
  expect((await old.end()).stdout).toBe("up\nold done\n");
  expect(await next.end()).toMatchObject({ code: 0, stdout: "new\n" });
  expect(l.daemon()).not.toBe(first);
});

test("an older heatpipe's daemon that can't read a newer one's configuration makes way for it", async () => {
  const [l, dir] = [await laptop({ config: byHand(m), env: { HEATPIPE_VERSION: "1" } }), await repo()];
  const old = await l.start(dir, "echo up; sleep 1.5; echo old done");
  await old.until("up");
  const first = l.daemon();
  // What only the newer one understands: here the older one's configuration breaks, and the newer one has a good one.
  const newer = { HEATPIPE_VERSION: "2", HEATPIPE_CONFIG: await tempDir({ "config.toml": byHand(m) }) };
  await write(l.configDir, { "config.toml": byHand(m, "disc = 50\n") });
  const next = await l.start(dir, "echo new", { env: newer });
  await next.until("Waiting for it to finish", "err");
  expect((await old.end()).stdout).toBe("up\nold done\n");
  expect(await next.end()).toMatchObject({ code: 0, stdout: "new\n" });
  expect(l.daemon()).not.toBe(first);
  // One that nobody can read is said, as ever, and not asked about again and again.
  const wrong = await l.heatpipe(dir, ["run", "--", "echo", "no"]);
  expect([wrong.code, wrong.stderr]).toEqual([125, expect.stringContaining("disc")]);
  await write(newer.HEATPIPE_CONFIG, { "config.toml": byHand(m, "disc = 50\n") });
  const both = await l.heatpipe(dir, ["run", "--", "echo", "no"], { env: { ...newer, HEATPIPE_VERSION: "3" } });
  expect([both.code, both.stderr]).toEqual([125, expect.stringContaining("disc")]);
});

test("a runner of another version is replaced when nothing runs on it", async () => {
  const dir = await repo();
  const l = await laptop({ config: byHand(m) });
  await l.heatpipe(dir, ["run", "--", "true"]);
  const other = path.join(l.state, "runner.js");
  await Bun.write(other, `${await Bun.file("dist/runner.js").text()}\n// another version\n`);
  const version = () => m.sh("readlink /var/lib/heatpipe/runner.js");
  const before = await version();
  const busy = await l.start(dir, "echo up; sleep 1.2; echo finished");
  await busy.until("up");
  // Another laptop's heatpipe, a newer one, on the same machine. Its command doesn't wait for that.
  const newer = await laptop({ config: byHand(m), env: { HEATPIPE_RUNNER: other } });
  expect(await newer.heatpipe(dir, ["run", "--", "echo", "new"])).toMatchObject({
    code: 0,
    stdout: "new\n",
    stderr: "",
  });
  expect([busy.said.out, await version()]).toEqual(["up\n", before]);
  expect((await busy.end()).stdout).toBe("up\nfinished\n");
  for (let i = 0; i < 100 && (await version()) === before; i++) await Bun.sleep(50);
  const replaced = await version();
  expect(replaced).not.toBe(before);
  // The first laptop's daemon is still in touch with the machine, and leaves the other's runner alone.
  await Bun.sleep(1500);
  expect(await version()).toBe(replaced);
  // And back, by one that says other things: it waits until its own is there.
  const again = await l.start(dir, "echo up; sleep 1.2");
  await again.until("up");
  const odd = await laptop({ config: byHand(m), env: { HEATPIPE_SPEAKS: "99" } });
  const waited = await odd.heatpipe(dir, ["run", "--", "echo", "odd"]);
  expect([waited.stdout, waited.stderr]).toEqual(["odd\n", expect.stringContaining("Waiting for it to finish")]);
  expect(await version()).toBe(before);
}, 30_000);

test("the daemon ends when there has been nothing to do for a while", async () => {
  const [l, dir] = [await laptop({ config: byHand(m), times: { alone: 600 } }), await repo()];
  await l.heatpipe(dir, ["run", "--", "true"]);
  const pid = l.daemon()!;
  expect(alive(pid)).toBe(true);
  await wait(async () => `${alive(pid)}`, "false");
  expect(l.ssh()).toEqual([]);
  expect((await l.heatpipe(dir, ["run", "--", "echo", "again"])).stdout).toBe("again\n");
});

test("a machine of one's own can't be deleted", async () => {
  const [l, dir] = [await laptop({ config: byHand(m) }), await repo()];
  await l.heatpipe(dir, ["run", "--", "true"]);
  const r = await l.heatpipe(dir, ["down", "--force"]);
  expect(r.code).toBe(125);
  expect(r.stderr).toContain("is your own machine, so there is nothing to delete");
  expect(await m.sh("echo here")).toBe("here");
});

test("a machine that can't be reached is said at once, with the reason", async () => {
  const dir = await repo();
  const l: Laptop = await laptop({ config: byHand({ ...m, host: "nowhere" }) });
  const start = Date.now();
  const r = await l.heatpipe(dir, ["run", "--", "true"]);
  expect(r.code).toBe(125);
  expect(r.stderr).toContain("nowhere");
  expect(Date.now() - start).toBeLessThan(10_000);
}, 15_000);
