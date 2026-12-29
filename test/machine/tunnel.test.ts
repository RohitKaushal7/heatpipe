import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { LinkLostError, openProject } from "../../src/laptop/link.ts";
import { settle, setupVersion } from "../../src/laptop/settle.ts";
import { installRunner, openTunnel } from "../../src/laptop/tunnel.ts";
import { tempDir } from "../fixtures.ts";
import { link, type Machine, newProject, startMachine, tunnel } from "./machine.ts";

let m: Machine;
beforeAll(async () => {
  m = await startMachine();
}, 300_000);
afterAll(async () => (await tunnel(m)).close());

const RUNNERS = "/var/lib/heatpipe/runner-*.js";
const pid = () => m.sh("systemctl show -p MainPID --value heatpipe-runner");

test("the first time the runner is installed and started, the second time it is left alone", async () => {
  await m.sh(`systemctl stop heatpipe-runner; rm -f ${RUNNERS} /var/lib/heatpipe/runner.js`);
  expect(await installRunner(m)).toBe("installed");
  const [files, running] = [await m.sh(`stat -c '%n %Y %i' ${RUNNERS}`), await pid()];
  expect(files.split("\n").length).toBe(1);
  expect(await installRunner(m)).toBe("same");
  expect([await m.sh(`stat -c '%n %Y %i' ${RUNNERS}`), await pid()]).toEqual([files, running]);
});

test("a runner's name is its contents', and one of another version is replaced and cleared away", async () => {
  await installRunner(m);
  const [hash, file] = (await m.sh(`sha256sum ${RUNNERS}`)).split(/\s+/);
  expect(file).toBe(`/var/lib/heatpipe/runner-${hash!.slice(0, 16)}.js`);
  expect(await m.sh("ls /var/lib/heatpipe | grep -c part || true")).toBe("0");
  await m.sh(
    "cd /var/lib/heatpipe && echo '// old' > runner-0000000000000000.js && ln -sfn runner-0000000000000000.js runner.js",
  );
  expect(await installRunner(m)).toBe("installed");
  expect(await m.sh(`ls ${RUNNERS}`)).toBe(file!);
  expect(await m.sh("readlink /var/lib/heatpipe/runner.js")).toBe(path.basename(file!));
});

test("several that find no runner at the same moment install it once, and nobody's is restarted", async () => {
  await m.sh(`systemctl stop heatpipe-runner; rm -f ${RUNNERS} /var/lib/heatpipe/runner.js`);
  const starts = () => m.sh("journalctl -u heatpipe-runner -o cat | grep -c '^Started' || true");
  const before = Number(await starts());
  await Promise.all(Array.from({ length: 5 }, (_, i) => installRunner(m, { onlyIfNone: i % 2 === 0 })));
  expect(Number(await starts()) - before).toBe(1);
  expect(await m.sh("systemctl is-active heatpipe-runner")).toBe("active");
});

test("the machine answers with an empty store for a project it doesn't know", async () => {
  const l = await link(m, newProject());
  expect(l.hello.have).toEqual({ commits: [], shallow: [] });
  expect(l.hello.base).toBeNull();
  l.close();
});

test("a project key can't lead out of its folder", async () => {
  await expect(link(m, { key: "../../etc", name: "app" })).rejects.toThrow("can't be a project key");
});

test("an unreachable host fails within 10 s and is named", async () => {
  const start = Date.now();
  // (an address that is for documentation, and answers to nobody)
  const nowhere = { ...m, name: "nowhere", address: "192.0.2.1" };
  const e = await installRunner(nowhere).catch((e) => e);
  expect(e.message).toContain("nowhere");
  const t = await openTunnel(nowhere, path.join(await tempDir(), "s")).catch((e) => e);
  expect(t.message).toContain("nowhere");
  expect(Date.now() - start).toBeLessThan(20_000);
}, 25_000);

test("a machine that isn't set up is named as one", async () => {
  await m.sh("mv /usr/local/bin/bun /usr/local/bin/bun-away");
  try {
    await expect(installRunner(m)).rejects.toThrow("isn't set up for heatpipe yet");
  } finally {
    await m.sh("mv /usr/local/bin/bun-away /usr/local/bin/bun");
  }
});

test("a tunnel that breaks says so, and its links end; a new one takes its place", async () => {
  await installRunner(m);
  const at = path.join(await tempDir(), "s");
  const first = await openTunnel(m, at);
  const l = await openProject(at, newProject());
  first.close();
  await first.closed;
  await l.wire.closed;
  expect(await openProject(at, newProject()).catch((e) => e)).toBeInstanceOf(LinkLostError);
  const second = await openTunnel(m, at);
  (await openProject(at, newProject())).close();
  second.close();
});

test("a socket path that is too long is refused in words", async () => {
  const at = path.join(await tempDir(), "x".repeat(100));
  await expect(openTunnel(m, at)).rejects.toThrow("107");
});

test("many links share one ssh connection", async () => {
  await tunnel(m);
  const before = await m.sh("pgrep -fc 'sshd: root' || true");
  const links = await Promise.all(Array.from({ length: 10 }, () => link(m, newProject())));
  expect(await m.sh("pgrep -fc 'sshd: root' || true")).toBe(before);
  for (const l of links) l.close();
});

test("several laptops that set up one machine at the same moment don't get in each other's way", async () => {
  const one = await startMachine("settle");
  for (let round = 0; round < 3; round++) {
    await one.sh("rm -f /usr/local/lib/heatpipe/setup-version");
    const all = Array.from({ length: 6 }, () => settle(one, AbortSignal.timeout(60_000)));
    expect((await Promise.allSettled(all)).map((r) => (r.status === "rejected" ? `${r.reason}` : "done"))).toEqual(
      all.map(() => "done"),
    );
    expect(await one.sh("cat /usr/local/lib/heatpipe/setup-version")).toBe(setupVersion);
  }
}, 90_000);
