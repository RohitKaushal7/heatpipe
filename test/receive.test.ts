import { expect, test } from "bun:test";
import { lstat, readdir, readlink, symlink } from "node:fs/promises";
import path from "node:path";
import { receiver } from "../src/laptop/receive.ts";
import { type Snapshot, takeSnapshot } from "../src/laptop/snapshot.ts";
import { tempDir, tempRepo, write } from "./fixtures.ts";

const file = (p: string, text = "x", mode = 0o644, more = false) => ({
  path: p,
  kind: "file" as const,
  mode,
  more,
  bytes: Buffer.from(text),
});
const link = (p: string, to: string) => ({ path: p, kind: "link" as const, mode: 0, bytes: Buffer.from(to) });
const later = () => Bun.sleep(20);
/** As at the start of a run, before anything comes back. */
const start = (asked: string[], sent: Snapshot[] = []) => receiver(asked, sent, Date.now());

test("files, folders and links are put where they were asked for", async () => {
  const dir = await tempDir({ "out/old.txt": "old\n" });
  await later();
  const { put, notes } = start([`${dir}/out`]);
  await put(file(`${dir}/out/deep/a.sh`, "a", 0o755));
  await put(file(`${dir}/out/old.txt`, "new"));
  await put(link(`${dir}/out/l`, "old.txt"));
  expect((await lstat(`${dir}/out/deep/a.sh`)).mode & 0o777).toBe(0o755);
  expect(await Bun.file(`${dir}/out/old.txt`).text()).toBe("new");
  expect(await readlink(`${dir}/out/l`)).toBe("old.txt");
  expect(notes).toEqual([]);
});

test("a file in several parts appears only once it is whole", async () => {
  const dir = await tempDir();
  const { put } = start([`${dir}/film.mp4`]);
  await put(file(`${dir}/film.mp4`, "one ", 0o644, true));
  expect(await Bun.file(`${dir}/film.mp4`).exists()).toBe(false);
  await put(file(`${dir}/film.mp4`, "two"));
  expect(await Bun.file(`${dir}/film.mp4`).text()).toBe("one two");
  expect(await readdir(dir)).toEqual(["film.mp4"]);
});

// The machine isn't trusted with the laptop's disk: others can log in to it.
test("a path nobody asked for is refused", async () => {
  const dir = await tempDir();
  const { put } = start([`${dir}/out`]);
  for (const p of [`${dir}/other`, `${dir}/out/../other`, `${dir}/outside`, "/etc/x", "out"])
    await expect(put(file(p))).rejects.toThrow("didn't ask for");
  expect(await Bun.file(`${dir}/other`).exists()).toBe(false);
});

test("nothing ever goes into a .git", async () => {
  const dir = await tempDir();
  const { put } = start([dir]);
  for (const p of [".git/hooks/post-checkout", "sub/.git/config", ".GIT/config", ".git"])
    await expect(put(file(`${dir}/${p}`))).rejects.toThrow(".git");
  expect(await readdir(dir)).toEqual([]);
});

test("nothing is written through a link", async () => {
  const dir = await tempDir();
  const outside = await tempDir({ keys: "mine" });
  await later();
  const { put } = start([`${dir}/out`]);
  await put(link(`${dir}/out/l`, outside));
  await expect(put(file(`${dir}/out/l/keys`, "theirs"))).rejects.toThrow("link");
  await put(link(`${dir}/out/k`, path.join(outside, "keys")));
  // A link the user already had on the way in is refused too, rather than followed.
  await write(dir, { "b/x": "" });
  await symlink(outside, `${dir}/b/l`);
  await expect(start([`${dir}/b`]).put(file(`${dir}/b/l/keys`, "theirs"))).rejects.toThrow("link");
  expect(await Bun.file(path.join(outside, "keys")).text()).toBe("mine");
});

test("asking for a folder and something in it doesn't open a way through a link", async () => {
  const dir = await tempDir();
  const outside = await tempDir({ config: "mine" });
  const { put } = start([`${dir}/dist/config`, `${dir}/dist`]);
  await put(link(`${dir}/dist`, outside));
  await expect(put(file(`${dir}/dist/config`, "theirs"))).rejects.toThrow("link");
  expect(await Bun.file(path.join(outside, "config")).text()).toBe("mine");
});

test("what was edited on the laptop during the run is kept, and the run's version put beside it", async () => {
  const dir = await tempRepo({ "docs/a.md": "sent\n", "docs/b.md": "sent\n", ".gitignore": "*.mp4\n" });
  await write(dir, { "docs/old.mp4": "old\n" });
  await later();
  const began = Date.now();
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const { put, notes } = receiver([`${dir}/docs`], [s], began);
  await write(dir, { "docs/a.md": "my newer words\n", "docs/made-since.txt": "mine\n" });
  for (const f of ["a.md", "b.md", "old.mp4", "made-since.txt"]) await put(file(`${dir}/docs/${f}`, "from the run\n"));
  const text = (f: string) => Bun.file(`${dir}/docs/${f}`).text();
  expect([await text("a.md"), await text("made-since.txt")]).toEqual(["my newer words\n", "mine\n"]);
  expect([await text("b.md"), await text("old.mp4")]).toEqual(["from the run\n", "from the run\n"]);
  expect(await text("a.md.from-heatpipe")).toBe("from the run\n");
  expect(notes.length).toBe(2);
  expect(notes[0]).toContain("a.md");
});
