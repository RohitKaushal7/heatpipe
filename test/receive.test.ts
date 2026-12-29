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

// What a routed command changed comes back without having been asked for by name.

/** As the laptop remembers what it wrote for other commands. */
function memory() {
  const wrote = new Map<string, string>();
  const say = (s: { size: number; mtimeMs: number }) => `${s.size} ${s.mtimeMs}`;
  return {
    isOurs: (f: string, s: { size: number; mtimeMs: number }) => wrote.get(f) === say(s),
    add: (f: string, s: { size: number; mtimeMs: number }) => void wrote.set(f, say(s)),
  };
}

test("changes are taken anywhere in the folders that went along, but for what starts something by itself", async () => {
  const [dir, other] = [await tempDir({ "a.txt": "a\n" }), await tempDir()];
  await later();
  const { put } = receiver([`${dir}/docs/package.json`], [], Date.now(), { within: [dir], packages: ["**/vendor"] });
  await put(file(`${dir}/a.txt`, "changed"));
  await put(file(`${dir}/new/b.snap`, "new"));
  await put(file(`${dir}/docs/package.json`, "asked for by name"));
  expect(await Bun.file(`${dir}/a.txt`).text()).toBe("changed");
  expect(await Bun.file(`${dir}/docs/package.json`).text()).toBe("asked for by name");
  for (const f of [
    ...["package.json", "sub/package.json", ".envrc", "mise.toml", ".mise.toml", ".npmrc", ".husky/pre-push"],
    ...[".vscode/tasks.json", "sub/.claude/settings.json", ".cursor/x", ".gitattributes", ".github/workflows/x.yml"],
    ...["node_modules/x/index.js", "p/node_modules/.bin/tsc", "vendor/x.js", ".Husky/x", "PACKAGE.JSON"],
  ])
    await expect(put(file(`${dir}/${f}`))).rejects.toThrow("didn't ask for");
  await expect(put(file(`${other}/x`))).rejects.toThrow("didn't ask for");
  await expect(put(file(`${dir}/.git/config`))).rejects.toThrow();
});

test("a file that heatpipe wrote for another command meanwhile is replaced, and one that a person edited isn't", async () => {
  const dir = await tempRepo({ "s.snap": "0\n", "t.snap": "0\n" });
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const wrote = memory();
  const began = Date.now();
  await later();
  const [one, two] = [1, 2].map(() => receiver([], [s], began, { within: [dir], packages: [], wrote }));
  for (const f of ["s.snap", "t.snap"]) await one!.put(file(`${dir}/${f}`, "from one"));
  await later();
  await write(dir, { "t.snap": "a person's" });
  for (const f of ["s.snap", "t.snap"]) await two!.put(file(`${dir}/${f}`, "from two"));
  expect(await Bun.file(`${dir}/s.snap`).text()).toBe("from two");
  expect(await Bun.file(`${dir}/t.snap`).text()).toBe("a person's");
  expect((await readdir(dir)).filter((f) => f !== ".git").sort()).toEqual(["s.snap", "t.snap", "t.snap.from-heatpipe"]);
  expect(two!.notes.length).toBe(1);
});
