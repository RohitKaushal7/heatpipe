import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { machineFiles } from "../src/laptop/machine-files.ts";
import { fresh } from "../src/laptop/userdata.ts";

test("everything in machine/ is carried along", async () => {
  expect(Object.keys(machineFiles).sort()).toEqual((await readdir(`${import.meta.dir}/../machine`)).sort());
});

test("a new machine is told its host key and its switch, in under a cloud's 64 KB or 32, and a new key each time", async () => {
  const [a, b] = await Promise.all([fresh(), fresh()]);
  expect(a.hostKey).toMatch(/^ssh-ed25519 \S+$/);
  expect(a.hostKey).not.toBe(b.hostKey);
  expect(a.userData.length).toBeLessThan(32_000);
  const config = JSON.parse(a.userData.replace(/^#cloud-config\n/, ""));
  expect(config.disable_root).toBe(false);
  expect(config.ssh_keys.ed25519_public).toBe(a.hostKey);
  expect(config.ssh_keys.ed25519_private).toStartWith("-----BEGIN OPENSSH PRIVATE KEY-----");
  expect(config.write_files.map((f: { path: string }) => f.path)).toEqual([
    "/usr/local/lib/heatpipe/off.sh",
    "/usr/local/lib/heatpipe/oracle-gone.sh",
    "/etc/systemd/system/heatpipe-off.service",
    "/etc/systemd/system/heatpipe-off.timer",
  ]);
});
