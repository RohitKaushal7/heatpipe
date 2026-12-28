import { expect, test } from "bun:test";
import { lstat, readlink, symlink } from "node:fs/promises";
import path from "node:path";
import { receiver } from "../src/laptop/receive.ts";
import { tempDir, write } from "./fixtures.ts";

const file = (p: string, text = "x", mode = 0o644) => ({
  path: p,
  kind: "file" as const,
  mode,
  bytes: Buffer.from(text),
});
const link = (p: string, to: string) => ({ path: p, kind: "link" as const, mode: 0, bytes: Buffer.from(to) });

test("files, folders and links are put where they were asked for", async () => {
  const dir = await tempDir({ "out/old.txt": "old\n" });
  const put = receiver([`${dir}/out`]);
  await put(file(`${dir}/out/deep/a.sh`, "a", 0o755));
  await put(file(`${dir}/out/old.txt`, "new"));
  await put(link(`${dir}/out/l`, "old.txt"));
  expect((await lstat(`${dir}/out/deep/a.sh`)).mode & 0o777).toBe(0o755);
  expect(await Bun.file(`${dir}/out/old.txt`).text()).toBe("new");
  expect(await readlink(`${dir}/out/l`)).toBe("old.txt");
});

// The machine isn't trusted with the laptop's disk: others can log in to it.
test("a path nobody asked for is refused", async () => {
  const dir = await tempDir();
  const put = receiver([`${dir}/out`]);
  for (const p of [`${dir}/other`, `${dir}/out/../other`, `${dir}/outside`, "/etc/x", "out"])
    await expect(put(file(p))).rejects.toThrow("didn't ask for");
  expect(await Bun.file(`${dir}/other`).exists()).toBe(false);
});

test("nothing is written through a link", async () => {
  const dir = await tempDir();
  const outside = await tempDir({ keys: "mine" });
  const put = receiver([`${dir}/out`]);
  await put(link(`${dir}/out/l`, outside));
  await expect(put(file(`${dir}/out/l/keys`, "theirs"))).rejects.toThrow("link");
  await put(link(`${dir}/out/k`, path.join(outside, "keys")));
  await put(file(`${dir}/out/k`, "theirs")); // replaces the link itself
  expect(await Bun.file(path.join(outside, "keys")).text()).toBe("mine");
  // A link the user already had on the way in is refused too, rather than followed.
  await write(dir, { "b/x": "" });
  await symlink(outside, `${dir}/b/l`);
  await expect(receiver([`${dir}/b`])(file(`${dir}/b/l/keys`, "theirs"))).rejects.toThrow("link");
});
