import { expect, test } from "bun:test";
import { rm, truncate } from "node:fs/promises";
import path from "node:path";
import { LargePackError, makePack, packCommit } from "../src/laptop/pack.ts";
import { takeSnapshot } from "../src/laptop/snapshot.ts";
import {
  applyTree,
  fingerprint,
  hasManyPacks,
  makeRepoView,
  openStore,
  type Store,
  tidyStore,
} from "../src/machine/store.ts";
import type { GitCtx } from "../src/shared/git.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

/** A machine's side: a store and a folder it fills. */
async function machine() {
  const store = await openStore(path.join(await tempDir(), "store"));
  const dir = await tempDir();
  const ctx: GitCtx = { gitDir: store.gitDir, workTree: dir, index: `${await tempDir()}/index`, machine: true };
  return { store, dir, ctx };
}

/** What a base build leaves behind: the main branch's newest commit, and nothing before it. */
async function giveBase(store: Store, repo: string, ref: string) {
  const commit = sh(repo, "git", "rev-parse", ref);
  const ctx = { gitDir: path.join(repo, ".git") };
  await store.add(await packCommit(ctx, commit, { cutAt: commit, have: { commits: [], shallow: [] } }), commit);
  return commit;
}

const big = "a line of text that isn't tiny\n".repeat(2000);

test("a one-line edit is a pack under 1 KB", async () => {
  const dir = await tempRepo({ "big.txt": big, "b.txt": "b\n" });
  const m = await machine();
  const stateRoot = await tempDir();
  const one = await takeSnapshot(dir, { stateRoot });
  await m.store.add(await makePack(one, await m.store.have()), one.commit);
  await write(dir, { "big.txt": `${big}one more\n` });
  const two = await takeSnapshot(dir, { stateRoot });
  const pack = await makePack(two, await m.store.have());
  expect(pack.bytes.length).toBeGreaterThan(0);
  expect(pack.bytes.length).toBeLessThan(1000);
  await m.store.add(pack, two.commit);
  await applyTree(m.ctx, null, two.tree);
  expect(await Bun.file(path.join(m.dir, "big.txt")).text()).toBe(`${big}one more\n`);
});

test("sends nothing the second time", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const m = await machine();
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  await m.store.add(await makePack(s, await m.store.have()), s.commit);
  expect((await makePack(s, await m.store.have())).bytes.length).toBe(0);
});

/** The laptop's folder and the machine's copy, asked the same questions. */
async function expectSameAnswers(laptop: string, onMachine: string) {
  for (const q of [
    ["rev-parse", "HEAD"],
    ["rev-parse", "--abbrev-ref", "HEAD"],
    ["merge-base", "HEAD", "origin/main"],
    ["status", "--porcelain"],
    ["diff"],
    ["diff", "--name-only", sh(laptop, "git", "merge-base", "HEAD", "origin/main")],
  ])
    expect(sh(onMachine, "git", ...q)).toBe(sh(laptop, "git", ...q));
}

test("a branch older than the base gives git's same answers", async () => {
  const dir = await tempRepo({ "big.txt": big, "a.txt": "a\n", "gone.txt": "g\n", "history.txt": "never needed\n" });
  await write(dir, { "history.txt": "changed\n" });
  sh(dir, "git", "commit", "-qam", "fork point");
  sh(dir, "git", "checkout", "-q", "-b", "feat");
  await write(dir, { "a.txt": "feat\n" });
  sh(dir, "git", "commit", "-qam", "mine");
  sh(dir, "git", "checkout", "-q", "main");
  await write(dir, { "big.txt": `${big}theirs\n`, "theirs.txt": "t\n" });
  sh(dir, "git", "add", "-A");
  sh(dir, "git", "commit", "-qm", "theirs");
  sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  sh(dir, "git", "checkout", "-q", "feat");

  const m = await machine();
  const base = await giveBase(m.store, dir, "main");
  await applyTree(m.ctx, null, `${base}^{tree}`);
  await write(dir, { "a.txt": "dirty\n", "new.txt": "n\n" });
  await rm(path.join(dir, "gone.txt"));
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const pack = await makePack(s, await m.store.have());
  await m.store.add(pack, s.commit);
  await applyTree(m.ctx, `${base}^{tree}`, s.tree);
  expect(await fingerprint(m.ctx)).toBe(s.tree);
  await makeRepoView(m.store, m.ctx, { ...s, ...pack });
  await expectSameAnswers(dir, m.dir);
  const old = sh(dir, "git", "rev-parse", "HEAD~2:history.txt"); // from before the fork: nothing on the machine needs it
  expect(() => sh(m.store.gitDir, "git", "cat-file", "-e", old)).toThrow();
});

test("a branch that merged main in gives git's same answers", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "b.txt": "b\n" });
  sh(dir, "git", "checkout", "-q", "-b", "feat");
  await write(dir, { "a.txt": "feat\n" });
  sh(dir, "git", "commit", "-qam", "mine");
  sh(dir, "git", "checkout", "-q", "main");
  await write(dir, { "b.txt": "main\n" });
  sh(dir, "git", "commit", "-qam", "theirs");
  sh(dir, "git", "checkout", "-q", "feat");
  sh(dir, "git", "merge", "-q", "--no-edit", "main");
  await write(dir, { "a.txt": "after\n" });
  sh(dir, "git", "commit", "-qam", "after the merge");
  sh(dir, "git", "checkout", "-q", "main");
  await write(dir, { "b.txt": "main again\n" });
  sh(dir, "git", "commit", "-qam", "theirs again");
  sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  sh(dir, "git", "checkout", "-q", "feat");
  const m = await machine();
  const base = await giveBase(m.store, dir, "main");
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const pack = await makePack(s, await m.store.have());
  await m.store.add(pack, s.commit);
  await applyTree(m.ctx, null, `${base}^{tree}`);
  await applyTree(m.ctx, `${base}^{tree}`, s.tree);
  expect(await fingerprint(m.ctx)).toBe(s.tree);
  await makeRepoView(m.store, m.ctx, { ...s, ...pack });
  await expectSameAnswers(dir, m.dir);
});

test("a branch that merged main in sends nothing from before either place it left main", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "b.txt": "b\n", "history.txt": "never needed\n" });
  const on = async (branch: string, files: Record<string, string>) => {
    sh(dir, "git", "checkout", "-q", branch);
    await write(dir, files);
    sh(dir, "git", "commit", "-qam", `on ${branch}`);
  };
  sh(dir, "git", "branch", "feat");
  await on("main", { "history.txt": "changed\n" });
  sh(dir, "git", "branch", "-f", "feat", "main");
  await on("feat", { "a.txt": "feat\n" });
  await on("main", { "b.txt": "main\n" });
  sh(dir, "git", "checkout", "-q", "feat");
  sh(dir, "git", "merge", "-q", "--no-edit", "main");
  sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  const m = await machine();
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const pack = await makePack(s, await m.store.have());
  await m.store.add(pack, s.commit);
  await applyTree(m.ctx, null, s.tree);
  await makeRepoView(m.store, m.ctx, { ...s, ...pack });
  await expectSameAnswers(dir, m.dir);
  expect(sh(m.dir, "git", "log", "--format=%s", "origin/main..HEAD")).toBe(
    sh(dir, "git", "log", "--format=%s", "origin/main..HEAD"),
  );
  const old = sh(dir, "git", "rev-parse", "main~2:history.txt");
  expect(() => sh(m.store.gitDir, "git", "cat-file", "-e", old)).toThrow();
});

for (const edited of [false, true])
  test(`a branch that ran before origin/main was known knows its merge base afterwards${edited ? ", edited since" : ""}`, async () => {
    const dir = await tempRepo({ "a.txt": "a\n", "big.txt": big });
    sh(dir, "git", "checkout", "-q", "-b", "feat");
    for (const text of ["one\n", "two\n", "three\n"]) {
      await write(dir, { "a.txt": text });
      sh(dir, "git", "commit", "-qam", text.trim());
    }
    const m = await machine();
    const stateRoot = await tempDir();
    const go = async () => {
      const s = await takeSnapshot(dir, { stateRoot });
      const pack = await makePack(s, await m.store.have());
      await m.store.add(pack, s.commit);
      return { s, pack };
    };
    await go();
    sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
    if (edited) await write(dir, { "a.txt": "four\n" });
    const { s, pack } = await go();
    await applyTree(m.ctx, null, s.tree);
    await makeRepoView(m.store, m.ctx, { ...s, ...pack });
    await expectSameAnswers(dir, m.dir);
    expect(sh(m.dir, "git", "log", "--format=%s", "origin/main..HEAD")).toBe("three\ntwo\none");
    expect((await go()).pack.bytes.length).toBe(0); // (once is enough)
  });

test("a detached HEAD stays detached, and a repo with no remote works", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  sh(dir, "git", "checkout", "-q", "--detach");
  const m = await machine();
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const pack = await makePack(s, await m.store.have());
  await m.store.add(pack, s.commit);
  await applyTree(m.ctx, null, s.tree);
  await makeRepoView(m.store, m.ctx, { ...s, ...pack });
  for (const q of [
    ["rev-parse", "--abbrev-ref", "HEAD"],
    ["rev-parse", "HEAD"],
    ["status", "--porcelain"],
  ])
    expect(sh(m.dir, "git", ...q)).toBe(sh(dir, "git", ...q));
});

test("a base commit the laptop has never fetched is ignored, not fatal", async () => {
  const other = await tempRepo({ "x.txt": "x\n" });
  const dir = await tempRepo({ "a.txt": "a\n" });
  const m = await machine();
  await giveBase(m.store, other, "main");
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  await m.store.add(await makePack(s, await m.store.have()), s.commit);
  await applyTree(m.ctx, null, s.tree);
  expect(await fingerprint(m.ctx)).toBe(s.tree);
});

test("a pack that got cut short is refused and leaves nothing claimed", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const m = await machine();
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const pack = await makePack(s, await m.store.have());
  await expect(m.store.add({ ...pack, bytes: pack.bytes.slice(0, -10) }, s.commit)).rejects.toThrow();
  expect((await m.store.have()).commits).toEqual([]);
});

test("a huge new file stops with its name and size, before any of it is read", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  await write(dir, { "clip.mov": "", "small.bin": "x".repeat(1000) });
  await truncate(path.join(dir, "clip.mov"), 20_000_000_000); // (takes no disk; reading it would take a minute)
  const e = await takeSnapshot(dir, { stateRoot: await tempDir() }).catch((e) => e);
  expect(e).toBeInstanceOf(LargePackError);
  expect(e.largest[0]).toEqual({ path: "clip.mov", bytes: 20_000_000_000 });
  expect(e.message).toContain("clip.mov (20 GB)");
  expect(e.message).toContain("--allow-large");
});

test("a large change to a tracked file stops too, and can be allowed", async () => {
  const dir = await tempRepo({ "data.bin": "x" });
  await write(dir, { "data.bin": Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))).toString("base64") });
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const e = await makePack(s, { commits: [], shallow: [] }, { maxBytes: 50_000 }).catch((e) => e);
  expect(e).toBeInstanceOf(LargePackError);
  expect(e.largest[0].path).toBe("data.bin");
  expect(
    (await makePack(s, { commits: [], shallow: [] }, { maxBytes: Number.POSITIVE_INFINITY })).bytes.length,
  ).toBeGreaterThan(50_000);
});

test("a large file is refused by its size, before it is packed", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const bytes = Buffer.concat(Array.from({ length: 80 }, () => crypto.getRandomValues(new Uint8Array(65_536))));
  await Bun.write(path.join(dir, "data.bin"), Buffer.concat(Array.from({ length: 20 }, () => bytes))); // 105 MB
  sh(dir, "git", "add", "data.bin"); // tracked, so only the pack's own check stands in the way
  const s = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const start = performance.now();
  const e = await makePack(s, { commits: [], shallow: [] }).catch((e) => e);
  expect(e).toBeInstanceOf(LargePackError);
  expect(performance.now() - start).toBeLessThan(500);
});

test("a store that several ask for at the same moment is made once", async () => {
  const dir = path.join(await tempDir(), "store.git");
  const all = await Promise.all(Array.from({ length: 12 }, () => openStore(dir)));
  expect(new Set(all).size).toBe(1);
  expect(await all[0]!.have()).toEqual({ commits: [], shallow: [] });
});

test("files that were asked for have a limit of their own, which only counts what the machine lacks", async () => {
  const noise = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("base64");
  const dir = await tempRepo({ ".gitignore": "out/\n", "a.txt": "a\n" });
  await write(dir, { "out/one.bin": noise(30_000), "new.txt": noise(30_000) });
  const [m, stateRoot] = [await machine(), await tempDir()];
  const s = await takeSnapshot(dir, { stateRoot, also: ["out/one.bin"] });
  const e = await makePack(s, await m.store.have(), { maxAlso: 20_000 }).catch((e) => e);
  expect(e).toBeInstanceOf(LargePackError);
  expect(e.largest.map((f: { path: string }) => f.path)).toEqual(["out/one.bin"]);
  await m.store.add(await makePack(s, await m.store.have(), { maxAlso: 60_000 }), s.commit);
  await write(dir, { "out/two.bin": noise(5000), "a.txt": noise(40_000) });
  const next = await takeSnapshot(dir, { stateRoot, also: ["out/one.bin", "out/two.bin"] });
  expect((await makePack(next, await m.store.have(), { maxAlso: 20_000 })).bytes.length).toBeGreaterThan(5000);
});

test("a store with many packs is put together, and nothing in it is lost, whatever no branch names", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "b.txt": big });
  const m = await machine();
  const stateRoot = await tempDir();
  const all: { commit: string; tree: string }[] = [];
  const edit = async (n: number) => {
    await write(dir, { "a.txt": `${n}\n`, [`new-${n % 7}.txt`]: `${n * 3}\n` });
    const s = await takeSnapshot(dir, { stateRoot });
    await m.store.add(await makePack(s, await m.store.have()), s.commit);
    all.push(s);
  };
  for (let n = 0; n < 12; n++) await edit(n);
  const git = (...args: string[]) => sh(m.store.gitDir, "git", "--git-dir", m.store.gitDir, ...args);
  const objects = () => git("cat-file", "--batch-check", "--batch-all-objects").split("\n").sort();
  const packs = () => git("count-objects", "-v").match(/^packs: (\d+)/m)![1];
  const before = objects();
  expect([await hasManyPacks(m.store.gitDir, 13), await hasManyPacks(m.store.gitDir, 12)]).toEqual([false, true]);
  expect(packs()).toBe("12");
  await write(m.store.gitDir, { "objects/pack/multi-pack-index.lock": "" }); // (one that was interrupted left this)
  await tidyStore(m.store.gitDir);
  expect(packs()).toBe("1");
  expect(objects()).toEqual(before);
  // It takes new ones as before, and every copy there ever was can still be made.
  for (let n = 12; n < 15; n++) await edit(n);
  for (const { tree } of all) {
    await applyTree(m.ctx, null, tree);
    expect(await fingerprint(m.ctx)).toBe(tree);
  }
});
