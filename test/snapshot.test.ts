import { expect, test } from "bun:test";
import { rename, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { type Snapshot, takeSnapshot, UnsupportedRepoError } from "../src/laptop/snapshot.ts";
import { git } from "../src/shared/git.ts";
import { executable, sh, tempDir, tempRepo, write } from "./fixtures.ts";

const snap = async (dir: string, o: { exclude?: string[]; stateRoot?: string } = {}) =>
  takeSnapshot(dir, { stateRoot: o.stateRoot ?? (await tempDir()), exclude: o.exclude });
/** The snapshot's files as "mode path". */
const files = async (s: Snapshot) =>
  (await git(s.ctx, ["ls-tree", "-r", s.tree]))
    .split("\n")
    .filter(Boolean)
    .map((l) => `${l.slice(0, 6)} ${l.split("\t")[1]}`);
const show = (s: Snapshot, file: string) => git(s.ctx, ["cat-file", "blob", `${s.tree}:${file}`]);

test("a clean worktree's fingerprint is HEAD's tree", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "b/c.txt": "c\n" });
  const s = await snap(dir);
  expect(s.tree).toBe(sh(dir, "git", "rev-parse", "HEAD^{tree}"));
  expect(s.head).toBe(sh(dir, "git", "rev-parse", "HEAD"));
  expect(s.branch).toBe("main");
});

test("sees an edit, a new file, a deletion and a mode change", async () => {
  const dir = await tempRepo({ "edit.txt": "1\n", "gone.txt": "g\n", "run.sh": "r\n", "same.txt": "s\n" });
  await write(dir, { "edit.txt": "2\n", "new/n.txt": "n\n" });
  await rm(path.join(dir, "gone.txt"));
  await executable(path.join(dir, "run.sh"));
  const s = await snap(dir);
  expect(await files(s)).toEqual(["100644 edit.txt", "100644 new/n.txt", "100755 run.sh", "100644 same.txt"]);
  expect(await show(s, "edit.txt")).toBe("2");
});

test("sees each edit when asked again and again", async () => {
  const dir = await tempRepo({ "a.txt": "0" });
  const stateRoot = await tempDir();
  for (const text of ["1", "2", "3"]) {
    await write(dir, { "a.txt": text }); // the same size, moments apart
    expect(await show(await snap(dir, { stateRoot }), "a.txt")).toBe(text);
  }
});

test("follows the repo from one commit to the next", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const stateRoot = await tempDir();
  await snap(dir, { stateRoot });
  await write(dir, { ".env.example": "KEY=\n" });
  sh(dir, "git", "add", "-A");
  sh(dir, "git", "commit", "-q", "-m", "two");
  const s = await snap(dir, { stateRoot });
  expect(s.tree).toBe(sh(dir, "git", "rev-parse", "HEAD^{tree}"));
  expect(s.leftOut).toEqual([]);
});

test("leaves the user's git state alone", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "b.txt": "b\n" });
  await write(dir, { "a.txt": "staged\n" });
  sh(dir, "git", "add", "a.txt");
  await write(dir, { "a.txt": "then changed\n", "new.txt": "n\n" });
  const state = async () => ({
    index: Bun.hash(await Bun.file(path.join(dir, ".git/index")).bytes()),
    refs: sh(dir, "git", "for-each-ref"),
    objects: sh(dir, "git", "count-objects", "-v"),
    status: sh(dir, "git", "--no-optional-locks", "status", "--porcelain"),
  });
  const before = await state();
  await snap(dir);
  expect(await state()).toEqual(before);
});

test("leaves out a new .env and names it, and counts a tracked .env.example", async () => {
  const dir = await tempRepo({ ".env.example": "KEY=\n", "a.txt": "a\n" });
  await write(dir, { ".env": "KEY=secret\n", "keys/id_ed25519": "private\n", ".env.example": "KEY=\nMORE=\n" });
  const s = await snap(dir);
  expect(s.leftOut).toEqual([".env", "keys/id_ed25519"]);
  expect(await files(s)).toEqual(["100644 .env.example", "100644 a.txt"]);
  expect(await show(s, ".env.example")).toBe("KEY=\nMORE=");
});

test("never sends a secret the repo un-ignores, or one with an odd name before it", async () => {
  const dir = await tempRepo({ ".gitignore": "!.env\n" });
  await write(dir, { ".env": "s\n", ":x/.env": "s\n", "-a b/ü/.env.local": "s\n", ":x/ok.txt": "k\n" });
  const s = await snap(dir);
  expect(s.leftOut).toEqual(["-a b/ü/.env.local", ".env", ":x/.env"]);
  expect(await files(s)).toEqual(["100644 .gitignore", "100644 :x/ok.txt"]);
});

test("files the repo ignores are neither sent nor named", async () => {
  const dir = await tempRepo({ ".gitignore": "dist/\n.env\n" });
  await write(dir, { "dist/out.js": "x\n", ".env": "x\n" });
  const s = await snap(dir);
  expect(await files(s)).toEqual(["100644 .gitignore"]);
  expect(s.leftOut).toEqual([]);
});

test("the project's excludes apply to new files only", async () => {
  const dir = await tempRepo({ "data/kept.json": "1\n" });
  await write(dir, { "data/kept.json": "2\n", "data/new.json": "n\n", "x.json": "x\n" });
  const s = await snap(dir, { exclude: ["data/", "/x.json"] });
  expect(await files(s)).toEqual(["100644 data/kept.json"]);
  expect(await show(s, "data/kept.json")).toBe("2");
  expect(s.leftOut).toEqual(["data/new.json", "x.json"]);
});

test("sees edits to files marked assume-unchanged or skip-worktree", async () => {
  const dir = await tempRepo({ "a.txt": "1\n", "b.txt": "1\n" });
  sh(dir, "git", "update-index", "--assume-unchanged", "a.txt");
  sh(dir, "git", "update-index", "--skip-worktree", "b.txt");
  await write(dir, { "a.txt": "2\n", "b.txt": "2\n" });
  const s = await snap(dir);
  expect([await show(s, "a.txt"), await show(s, "b.txt")]).toEqual(["2", "2"]);
});

test("works mid-merge-conflict with the files as they are", async () => {
  const dir = await tempRepo({ "a.txt": "one\n" });
  sh(dir, "git", "checkout", "-q", "-b", "other");
  await write(dir, { "a.txt": "two\n" });
  sh(dir, "git", "commit", "-qam", "two");
  sh(dir, "git", "checkout", "-q", "main");
  await write(dir, { "a.txt": "three\n" });
  sh(dir, "git", "commit", "-qam", "three");
  expect(() => sh(dir, "git", "merge", "other")).toThrow();
  const text = await show(await snap(dir), "a.txt");
  expect(text).toContain("<<<<<<<");
  expect(text).toBe((await Bun.file(path.join(dir, "a.txt")).text()).trimEnd());
});

test("works in a repo with no commits", async () => {
  const dir = await tempDir({ "a.txt": "a\n" });
  sh(dir, "git", "init", "-q", "-b", "main");
  const s = await snap(dir);
  expect(s.head).toBeNull();
  expect(await files(s)).toEqual(["100644 a.txt"]);
});

test("works in a plain folder, twice, with the same commit id", async () => {
  const dir = await tempDir({ "render.mjs": "x\n", "in/a.svg": "y\n" });
  const stateRoot = await tempDir();
  const [one, two] = [await snap(dir, { stateRoot }), await snap(dir, { stateRoot })];
  expect(await files(one)).toEqual(["100644 in/a.svg", "100644 render.mjs"]);
  expect([one.head, one.branch, one.mergeBase]).toEqual([null, null, null]);
  expect(two.commit).toBe(one.commit);
  expect(await Bun.file(path.join(dir, ".git/HEAD")).exists()).toBe(false);
});

test("leaves out a nested git repo and names it", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  await write(dir, { "vendor/lib/x.txt": "x\n" });
  sh(path.join(dir, "vendor/lib"), "git", "init", "-q");
  sh(path.join(dir, "vendor/lib"), "git", "add", "-A");
  sh(path.join(dir, "vendor/lib"), "git", "commit", "-qm", "x");
  const s = await snap(dir);
  expect(await files(s)).toEqual(["100644 a.txt"]);
  expect(s.leftOut).toEqual(["vendor/lib/"]);
});

test("cwd is kept relative to the root", async () => {
  const dir = await tempRepo({ "a/b/c.txt": "c\n" });
  const s = await snap(path.join(dir, "a/b"));
  expect(s.cwd).toBe("a/b");
  expect(s.root).toBe(sh(dir, "git", "rev-parse", "--show-toplevel"));
});

test("a linked worktree is its own folder with the repo's history", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const wt = path.join(await tempDir(), "wt");
  sh(dir, "git", "worktree", "add", "-q", "-b", "feat", wt);
  await write(wt, { "a.txt": "feat\n" });
  const s = await snap(wt);
  expect([s.branch, await show(s, "a.txt")]).toEqual(["feat", "feat"]);
});

test("names the merge base with the main branch", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const fork = sh(dir, "git", "rev-parse", "HEAD");
  sh(dir, "git", "checkout", "-q", "-b", "feat");
  sh(dir, "git", "commit", "-q", "--allow-empty", "-m", "mine");
  sh(dir, "git", "checkout", "-q", "main");
  sh(dir, "git", "commit", "-q", "--allow-empty", "-m", "theirs");
  sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  sh(dir, "git", "checkout", "-q", "feat");
  expect((await snap(dir)).mergeBase).toBe(fork);
});

test("follows symlinks nowhere", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  await symlink("/etc/hostname", path.join(dir, "out"));
  await symlink("a.txt", path.join(dir, "in"));
  const s = await snap(dir);
  expect(await files(s)).toEqual(["100644 a.txt", "120000 in", "120000 out"]);
  expect(await show(s, "out")).toBe("/etc/hostname");
});

test("refuses submodules, LFS and content filters, and says which", async () => {
  const sub = await tempRepo({ "a.txt": "a\n" });
  await write(sub, { "vendor/lib/x.txt": "x\n" });
  sh(path.join(sub, "vendor/lib"), "git", "init", "-q");
  sh(path.join(sub, "vendor/lib"), "git", "commit", "-q", "--allow-empty", "-m", "x");
  sh(sub, "git", "add", "vendor/lib");
  sh(sub, "git", "commit", "-qm", "sub");
  expect(snap(sub)).rejects.toThrow(UnsupportedRepoError);
  expect(snap(sub)).rejects.toThrow("vendor/lib is a submodule");
  const lfs = await tempRepo({ ".gitattributes": "*.psd filter=lfs diff=lfs\n", "a.psd": "x\n" });
  expect(snap(lfs)).rejects.toThrow("filter=lfs");
});

test("a folder that moved is a different folder", async () => {
  const stateRoot = await tempDir();
  const dir = await tempDir({ "a.txt": "a\n" });
  const one = await snap(dir, { stateRoot });
  await rename(dir, `${dir}-moved`);
  const two = await snap(`${dir}-moved`, { stateRoot });
  expect(two.tree).toBe(one.tree);
  expect(two.ctx.gitDir).not.toBe(one.ctx.gitDir);
  await rm(`${dir}-moved`, { recursive: true });
});

test("many at once in one folder all agree", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  await write(dir, { "b.txt": "b\n" });
  const stateRoot = await tempDir();
  const trees = await Promise.all(Array.from({ length: 8 }, async () => (await snap(dir, { stateRoot })).tree));
  expect(new Set(trees).size).toBe(1);
});
