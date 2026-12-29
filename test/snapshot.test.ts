import { expect, test } from "bun:test";
import { rename, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { type Snapshot, takeSnapshot, UnsupportedRepoError } from "../src/laptop/snapshot.ts";
import { git, gitBytes } from "../src/shared/git.ts";
import { executable, sh, tempDir, tempRepo, write } from "./fixtures.ts";

const snap = async (dir: string, o: { exclude?: string[]; stateRoot?: string; also?: string[] } = {}) =>
  takeSnapshot(dir, { stateRoot: o.stateRoot ?? (await tempDir()), exclude: o.exclude, also: o.also });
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

test("a new file whose name isn't UTF-8 stays behind and is named, and the rest is sent", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  sh(dir, "bash", "-c", "echo x > $'caf\\xe9.txt'; mkdir $'d\\xe9'; echo x > $'d\\xe9/in.txt'; echo k > é.txt");
  const s = await snap(dir);
  expect(s.leftOut).toEqual(["caf\ufffd.txt", "d\ufffd/in.txt"]);
  expect(await files(s)).toEqual(["100644 a.txt", "100644 é.txt"]);
  expect((await snap(dir)).tree).toBe(s.tree);
});

test("a tracked file whose name isn't UTF-8 is sent, edits and all", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  sh(dir, "bash", "-c", "echo x > $'caf\\xe9.txt'; git add -A; git commit -qm odd");
  expect((await snap(dir)).tree).toBe(sh(dir, "git", "rev-parse", "HEAD^{tree}"));
  sh(dir, "bash", "-c", "echo edited > $'caf\\xe9.txt'");
  const { tree, leftOut } = await snap(dir);
  sh(dir, "git", "add", "-A");
  expect([tree, leftOut]).toEqual([sh(dir, "git", "write-tree"), []]);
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
  await expect(snap(sub)).rejects.toThrow(UnsupportedRepoError);
  await expect(snap(sub)).rejects.toThrow("vendor/lib is a submodule");
  const lfs = await tempRepo({ ".gitattributes": "*.psd filter=lfs diff=lfs\n", "a.psd": "x\n" });
  await expect(snap(lfs)).rejects.toThrow("filter=lfs");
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

test("many at once in one folder all agree, also the first ones ever and while the repo moves on", async () => {
  const dir = await tempRepo({ ".gitignore": "gen/\n", "a.txt": "a\n" });
  await write(dir, { "gen/tracked.ts": "t\n", ".env.example": "KEY=\n" });
  sh(dir, "git", "add", "-A", "-f");
  sh(dir, "git", "commit", "-qm", "tracked, though ignored");
  for (let round = 0; round < 12; round++) {
    const stateRoot = await tempDir();
    await write(dir, { "b.txt": `${round}\n` });
    if (round % 3 === 2) sh(dir, "git", "commit", "-q", "--allow-empty", "-m", `${round}`);
    if (round % 3 === 1) sh(dir, "git", "add", "-A");
    const all = await Promise.all(Array.from({ length: 8 }, () => snap(dir, { stateRoot })));
    expect(new Set(all.map((s) => s.tree)).size).toBe(1);
    expect(await files(all[0]!)).toEqual([
      "100644 .env.example",
      "100644 .gitignore",
      "100644 a.txt",
      "100644 b.txt",
      "100644 gen/tracked.ts",
    ]);
    expect((await snap(dir, { stateRoot })).tree).toBe(all[0]!.tree);
  }
}, 30_000); // (over a thousand processes, on a laptop that may have other work)

// From here: what the first review found.

test("a refused run doesn't make later ones miss committed files", async () => {
  const dir = await tempRepo({ ".gitignore": "gen/\n", "a.txt": "a\n" });
  const stateRoot = await tempDir();
  await snap(dir, { stateRoot });
  await write(dir, { "gen/schema.ts": "export {}\n" });
  sh(dir, "git", "add", "-f", "gen/schema.ts");
  sh(dir, "git", "commit", "-qm", "schema");
  await write(dir, { "big.mov": "x".repeat(2000) });
  await expect(takeSnapshot(dir, { stateRoot, maxBytes: 1000 })).rejects.toThrow("big.mov");
  await rm(path.join(dir, "big.mov"));
  expect((await snap(dir, { stateRoot })).tree).toBe(sh(dir, "git", "rev-parse", "HEAD^{tree}"));
});

test("files are carried byte for byte, whatever .gitattributes and autocrlf say", async () => {
  const dir = await tempRepo({ ".gitattributes": "* text=auto\n*.sh text eol=lf\n", "lf.txt": "a\n" });
  sh(dir, "git", "config", "core.autocrlf", "input");
  await write(dir, { "win.csv": "a,b\r\nc,d\r\n", "run.sh": "echo\r\n", "lf.txt": "a\r\n" });
  const exact = async () => {
    const s = await snap(dir);
    for (const f of ["win.csv", "run.sh", "lf.txt"])
      expect(Buffer.from(await gitBytes(s.ctx, ["cat-file", "blob", `${s.tree}:${f}`])).toString()).toBe(
        await Bun.file(path.join(dir, f)).text(),
      );
  };
  await exact();
  sh(dir, "git", "add", "-A"); // git now holds them with LF, and calls the files on disk unchanged
  sh(dir, "git", "commit", "-qm", "converted");
  await exact();
});

test("a file sent once is dropped when it is ignored or excluded later, and named again", async () => {
  for (const make of [() => tempRepo({ "a.txt": "a\n" }), () => tempDir({ "a.txt": "a\n" })]) {
    const dir = await make();
    const stateRoot = await tempDir();
    await write(dir, { "creds.json": "1\n", "customers.json": "1\n", "fine.json": "1\n" });
    expect(await files(await snap(dir, { stateRoot }))).toContain("100644 creds.json");
    await write(dir, { ".gitignore": "creds.json\n", "creds.json": "2\n", "customers.json": "2\n" });
    const s = await snap(dir, { stateRoot, exclude: ["customers.json"] });
    expect(await files(s)).toEqual(["100644 .gitignore", "100644 a.txt", "100644 fine.json"]);
    expect(s.leftOut).toEqual(["customers.json"]);
  }
});

test("a folder sent along leaves out what the repo around it ignores", async () => {
  const dir = await tempRepo({
    ".gitignore": "service-account.json\nassets/\n",
    "tools/a.js": "a\n",
    "tools/kept.log": "k\n",
  });
  await write(dir, { ".git/info/exclude": "notes.txt\n*.log\n" });
  await write(dir, {
    "tools/service-account.json": "s\n",
    "tools/notes.txt": "n\n",
    "tools/new.js": "n\n",
    "assets/logo.svg": "l\n",
    "assets/notes.txt": "n\n",
  });
  const send = async (d: string, exclude?: string[]) =>
    files(await takeSnapshot(path.join(dir, d), { stateRoot: await tempDir(), plain: true, exclude }));
  expect(await send("tools")).toEqual(["100644 a.js", "100644 kept.log", "100644 new.js"]);
  expect(await send("tools", ["/tools/new.js"])).toEqual(["100644 a.js", "100644 kept.log"]);
  // Named itself although ignored: then it is wanted, whole.
  expect(await send("assets")).toEqual(["100644 logo.svg", "100644 notes.txt"]);
});

test("a file that vanishes while it is being read doesn't fail the snapshot", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const stateRoot = await tempDir();
  let stop = false;
  const saving = (async () => {
    for (let i = 0; !stop; i++) {
      await write(dir, { [`.a.txt.${i}.tmp`]: `${i}\n` });
      await Bun.sleep(1);
      await rename(path.join(dir, `.a.txt.${i}.tmp`), path.join(dir, "a.txt"));
    }
  })();
  try {
    for (let i = 0; i < 40; i++) await snap(dir, { stateRoot });
  } finally {
    stop = true;
    await saving;
  }
});

for (const split of [true, false])
  test(`an edit of the same size, in the same second as the last commit, is seen in the next one too${split ? ", split index" : ""}`, async () => {
    const dir = await tempRepo({ "a.txt": "a\n", "b.txt": "b\n" });
    if (split) sh(dir, "git", "config", "core.splitIndex", "true");
    // Everything within one second, and the snapshot in the next: git compares whole seconds.
    await Bun.sleep(1000 - (Date.now() % 1000));
    await write(dir, { "a.txt": "1\n" });
    sh(dir, "git", "commit", "-qam", "one");
    await write(dir, { "a.txt": "2\n" });
    const spent = Date.now() % 1000;
    expect(spent).toBeLessThan(900);
    await Bun.sleep(1010 - spent);
    expect(await show(await snap(dir), "a.txt")).toBe("2");
  });

test("the user's .git isn't written to and their hooks don't run, split index or not", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "b.txt": "b\n" });
  sh(dir, "git", "config", "core.splitIndex", "true");
  sh(dir, "git", "update-index", "--split-index");
  await write(dir, {
    ".git/hooks/post-index-change": `#!/bin/sh\ntouch ${dir}/hook-ran\n`,
    "a.txt": "2\n",
    "new.txt": "n\n",
  });
  await executable(path.join(dir, ".git/hooks/post-index-change"));
  const inside = () => sh(dir, "sh", "-c", "find .git -type f | sort | xargs sha1sum");
  const before = inside();
  const s = await snap(dir);
  expect(await files(s)).toEqual(["100644 a.txt", "100644 b.txt", "100644 new.txt"]);
  expect(await show(s, "a.txt")).toBe("2");
  expect(inside()).toBe(before);
  expect(await Bun.file(path.join(dir, "hook-ran")).exists()).toBe(false);
});

/** A project with files that git ignores. */
const withIgnored = async () => {
  const dir = await tempRepo({ ".gitignore": "out/\n*.log\n.env\n", "a.txt": "a\n", "docs/b.txt": "b\n" });
  await write(dir, {
    ...{ "out/clip.mp4": "clip\n", "out/other.mp4": "no\n", "out/deep/c.txt": "c\n", "out/deep/.env": "s\n" },
    ...{ "docs/b.log": "l\n", ".env": "s\n" },
  });
  return dir;
};

test("an ignored file that is asked for goes along, and what lies beside it doesn't", async () => {
  const [dir, stateRoot] = [await withIgnored(), await tempDir()];
  const usual = await snap(dir, { stateRoot });
  const s = await snap(dir, { stateRoot, also: ["out/clip.mp4"] });
  expect(await files(s)).toEqual([...(await files(usual)), "100644 out/clip.mp4"]);
  expect([await show(s, "out/clip.mp4"), s.also]).toEqual(["clip", ["out/clip.mp4"]]);
  await write(dir, { "out/clip.mp4": "changed\n" });
  expect(await show(await snap(dir, { stateRoot, also: ["out/clip.mp4"] }), "out/clip.mp4")).toBe("changed");
  // The next command doesn't ask for it, and doesn't get it.
  const after = await snap(dir, { stateRoot });
  expect([after.tree, after.also]).toEqual([usual.tree, []]);
});

test("a new file that was asked for by name counts among them, though git doesn't ignore it", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  await write(dir, { "clip.mp4": "clip", "other.mp4": "other", "new/b.txt": "b" });
  const s = await snap(dir, { also: ["clip.mp4", "a.txt", "new"] });
  expect(s.also).toEqual(["clip.mp4", "new/b.txt"]); // (so that a limit for what a command names is about these too)
  expect(s.tree).toBe((await snap(dir)).tree);
});

test("an ignored folder that is asked for goes along whole, but for what looks like a secret", async () => {
  const s = await snap(await withIgnored(), { also: ["out/deep", "out/deep/"] });
  expect(s.also).toEqual(["out/deep/c.txt"]);
  expect(s.leftOut).toEqual(["out/deep/.env"]);
});

test("asking for what git knows, or for what isn't there, changes nothing", async () => {
  const dir = await withIgnored();
  const s = await snap(dir, { also: ["a.txt", "docs", "nowhere.txt", "nowhere/x"] });
  expect([s.tree, s.also]).toEqual([(await snap(dir)).tree, []]);
});

test("a file that looks like a secret goes along if it is asked for by its own name", async () => {
  expect((await snap(await withIgnored(), { also: [".env"] })).also).toEqual([".env"]);
});
