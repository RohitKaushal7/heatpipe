import { afterEach, expect, test } from "bun:test";
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { newKey } from "../src/laptop/oracle-setup.ts";
import { laptopId, socketDir } from "../src/laptop/places.ts";
import { deleteToken, packed, readToken, saveToken, unpacked } from "../src/laptop/token.ts";
import { tempDir } from "./fixtures.ts";

const before = { ...process.env };
afterEach(() => {
  for (const k of ["HEATPIPE_STATE", "HEATPIPE_CONFIG", "HEATPIPE_KEYCHAIN", "XDG_RUNTIME_DIR", "HEATPIPE_SOCKETS"])
    if (before[k] === undefined) delete process.env[k];
    else process.env[k] = before[k];
});

test("without a keychain the token is in a file only this user can read, and it is said where", async () => {
  process.env.HEATPIPE_STATE = await tempDir();
  process.env.HEATPIPE_KEYCHAIN = "off";
  expect(await readToken("work")).toBeNull();
  const where = await saveToken("work", "dop_v1_abc");
  expect(where).toBe(path.join(process.env.HEATPIPE_STATE, "tokens", "work"));
  expect(statSync(where).mode & 0o777).toBe(0o600);
  expect(statSync(path.dirname(where)).mode & 0o777).toBe(0o700);
  await saveToken("work", "dop_v1_def");
  expect(await readToken("work")).toBe("dop_v1_def");
  expect(await readToken("other")).toBeNull();
  await deleteToken("work");
  expect(await readToken("work")).toBeNull();
  await deleteToken("work");
});

test("a name can't lead out of the folder", async () => {
  process.env.HEATPIPE_STATE = await tempDir();
  process.env.HEATPIPE_KEYCHAIN = "off";
  await expect(saveToken("../evil", "x")).rejects.toThrow("../evil");
});

test("the laptop's id is made once and stays", async () => {
  process.env.HEATPIPE_CONFIG = path.join(await tempDir(), "config");
  const ids = await Promise.all([laptopId(), laptopId(), laptopId()]);
  expect(ids[0]).toMatch(/^[a-z0-9]{8}$/);
  expect(new Set([...ids, await laptopId()]).size).toBe(1);
});

test("two laptops that share the configuration's folder have an id each, and one from before stays with who had it", async () => {
  process.env.HEATPIPE_CONFIG = await tempDir({ "laptop-id": "abcd1234\n" });
  expect(await laptopId("one")).toBe("abcd1234");
  const two = await laptopId("two");
  expect(two).toMatch(/^[a-z0-9]{8}$/);
  expect(two).not.toBe("abcd1234");
  expect([await laptopId("one"), await laptopId("two")]).toEqual(["abcd1234", two]);
});

test("the socket folder is short and private, with and without a runtime folder", async () => {
  delete process.env.HEATPIPE_SOCKETS;
  process.env.XDG_RUNTIME_DIR = await tempDir();
  expect(socketDir()).toBe(path.join(process.env.XDG_RUNTIME_DIR, "heatpipe"));
  delete process.env.XDG_RUNTIME_DIR;
  const dir = socketDir();
  expect(dir).toBe(`/tmp/heatpipe-${process.getuid!()}`);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
});

test("a socket folder that belongs to someone else or is open to others isn't used", async () => {
  const dir = await tempDir();
  mkdirSync(path.join(dir, "heatpipe"), { mode: 0o777 });
  Bun.spawnSync(["chmod", "777", path.join(dir, "heatpipe")]);
  process.env.XDG_RUNTIME_DIR = dir;
  delete process.env.HEATPIPE_SOCKETS;
  expect(() => socketDir()).toThrow("other users have access");
});

test("a key comes back from a keychain that reads backslashes its own way", () => {
  // As GLib reads a value in a key file, which is where GNOME's keyring keeps what has no password.
  const glib = (s: string) =>
    s
      .replace(/^\s+/, "")
      .replace(/\\(.)/g, (_, c) => ({ n: "\n", s: " ", t: "\t", r: "\r", "\\": "\\" })[c as "n"] ?? c);
  const { pem } = newKey();
  const key = JSON.stringify({ tenancy: "ocid1.tenancy.oc1..a", ads: ["x:AP-1"], key: pem });
  expect(glib(key)).not.toBe(key);
  expect(packed(key)).not.toMatch(/[\\\n]/);
  expect(unpacked(glib(packed(key)))).toBe(key);
  expect(unpacked(glib(key))).toBe(key); // (one from before)
  const token = `dop_v1_${"a1".repeat(32)}`;
  expect(packed(token)).toBe(token); // (which an older heatpipe can read too)
  expect(unpacked(glib(packed(token)))).toBe(token);
});
