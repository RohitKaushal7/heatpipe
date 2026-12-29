import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, readdir, readlink, realpath, symlink } from "node:fs/promises";
import path from "node:path";
import { GIT_HOOKS, hooksIn, receiver } from "../src/laptop/receive.ts";
import { type Snapshot, takeSnapshot } from "../src/laptop/snapshot.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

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
    await expect(put(file(p))).rejects.toThrow("wasn't requested");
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
  const { put, notes } = start([`${dir}/out`]);
  await put(link(`${dir}/out/l`, outside));
  await put(link(`${dir}/out/k`, path.join(outside, "keys")));
  expect([await readdir(dir), notes.length]).toEqual([[], 2]);
  // A link the user already had on the way in is refused too, rather than followed.
  await write(dir, { "b/x": "" });
  await symlink(outside, `${dir}/b/l`);
  await expect(start([`${dir}/b`]).put(file(`${dir}/b/l/keys`, "theirs"))).rejects.toThrow("link");
  expect(await Bun.file(path.join(outside, "keys")).text()).toBe("mine");
});

test("a file in several parts can't turn into a link, nor a link into a file", async () => {
  const [dir, outside] = [await tempDir({ "a.txt": "a\n" }), await tempDir({ rc: "mine\n" })];
  const rc = path.join(outside, "rc");
  const more = { more: true };
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir() });
  for (const o of [{ within: [dir] }, {}]) {
    const { put, drop, notes } = receiver([`${dir}/film.mp4`], [sent], Date.now(), o);
    const tried: Error[] = [];
    const send = (f: Parameters<typeof put>[0]) => put(f).catch((e) => void tried.push(e));
    await send({ ...link(`${dir}/film.mp4`, rc), ...more });
    await send(file(`${dir}/film.mp4`, "theirs\n"));
    await send({ ...link(`${dir}/film.mp4`, "a.txt"), ...more });
    await send(file(`${dir}/film.mp4`, "theirs\n", 0o644, true));
    await send(link(`${dir}/film.mp4`, rc));
    await send(file(`${dir}/film.mp4`, "theirs\n"));
    await drop();
    expect([o.within?.length ?? 0, await Bun.file(rc).text(), await Bun.file(`${dir}/a.txt`).text()]).toEqual([
      ...[o.within?.length ?? 0, "mine\n", "a\n"],
    ]);
    expect(tried.length + notes.length).toBeGreaterThan(0);
    expect((await readdir(dir)).filter((f) => f.startsWith(".heatpipe"))).toEqual([]);
  }
});

test("asking for a folder and something in it doesn't open a way through a link", async () => {
  const dir = await tempDir();
  const outside = await tempDir({ config: "mine" });
  await symlink(outside, `${dir}/dist`);
  const { put } = start([`${dir}/dist/config`, `${dir}/dist`]);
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
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir() });
  await later();
  const within = { within: [dir], packages: ["**/vendor"], starts: ["scripts/hooks"] };
  const { put, notes } = receiver([`${dir}/docs/package.json`], [sent], Date.now(), within);
  await put(file(`${dir}/a.txt`, "changed"));
  await put(file(`${dir}/new/b.snap`, "new"));
  await put(file(`${dir}/docs/package.json`, "asked for by name"));
  expect(await Bun.file(`${dir}/a.txt`).text()).toBe("changed");
  expect(await Bun.file(`${dir}/docs/package.json`).text()).toBe("asked for by name");
  const never = [
    ...["package.json", "sub/package.json", ".envrc", "mise.toml", ".mise.toml", ".npmrc", ".husky/pre-push"],
    ...[".vscode/tasks.json", "sub/.claude/settings.json", ".cursor/x", ".gitattributes", ".github/workflows/x.yml"],
    ...["node_modules/x/index.js", "p/node_modules/.bin/tsc", "vendor/x.js", ".Husky/x", "PACKAGE.JSON"],
    ...[".mcp.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "uv.lock"],
    ...[".mise/config.toml", ".config/mise/config.toml", ".cargo/config.toml", ".lefthook.yml", "lefthook-local.yml"],
    ...[
      "flake.nix",
      "CLAUDE.md",
      "sub/AGENTS.md",
      ".pnp.cjs",
      ".yarn/releases/yarn.cjs",
      ".exrc",
      "scripts/hooks/pre-push",
    ],
    ...[
      "opencode.json",
      ".lazy.lua",
      ".envrc.local",
      ".simple-git-hooks.cjs",
      "devenv.nix",
      "deno.lock",
      "Gemfile.lock",
    ],
    ...["composer.lock", ".vite-hooks/pre-commit"],
    ...[".env", "sub/.env.local", "dev.key", "id_rsa"],
  ];
  // Each is refused and named, and doesn't stop what comes after it.
  for (const f of never) await put(file(`${dir}/${f}`));
  expect(notes.length).toBe(never.length);
  for (const [i, f] of never.entries()) expect(notes[i]).toContain(`${dir}/${f}`);
  for (const f of [`${other}/x`, `${dir}/.git/config`, `${dir}/../up.txt`]) await put(file(f));
  expect(notes.length).toBe(never.length + 3);
  await put(file(`${dir}/last.txt`, "last"));
  expect((await readdir(dir)).sort()).toEqual(["a.txt", "docs", "last.txt", "new"]);
  expect(await readdir(other)).toEqual([]);
});

test("the repo's own hooks are where it says, also when that folder only leads to the scripts", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  expect(await hooksIn(dir)).toEqual([]);
  for (const [said, want] of [
    ["scripts/hooks", ["scripts/hooks"]],
    ["tools/husky/_", ["tools/husky"]],
    [".vite-hooks/_/", [".vite-hooks"]],
    [`${dir}/hooks`, ["hooks"]],
    ["/usr/share/hooks", []],
    ["../hooks", []],
    ["_", ["_", ...GIT_HOOKS]],
    [".", GIT_HOOKS],
  ] as const) {
    sh(dir, "git", "config", "core.hooksPath", said);
    expect([said, await hooksIn(dir)]).toEqual([said, [...want]]);
  }
});

test("a file that was never sent isn't replaced by a change, and it says so", async () => {
  const dir = await tempRepo({ ".gitignore": "*.db\ncoverage/\n", "a.txt": "a\n" });
  await write(dir, { "notes.md": "mine\n", "local.db": "mine\n", "coverage/x.json": "old\n", "dump.json": "mine\n" });
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir(), exclude: ["/notes.md", "/dump.json"] });
  await later();
  const o = { within: [dir], brings: ["coverage/"] };
  const { put, notes } = receiver([`${dir}/dump.json`], [sent], Date.now(), o);
  for (const f of ["notes.md", "local.db", "new.db", "coverage/x.json", "dump.json"])
    await put(file(`${dir}/${f}`, "theirs"));
  const text = (f: string) => Bun.file(`${dir}/${f}`).text();
  expect([await text("notes.md"), await text("local.db")]).toEqual(["mine\n", "mine\n"]);
  expect(await text("notes.md.from-heatpipe")).toBe("theirs");
  // Wanted back by the project, or named for the command: these are to be replaced.
  expect([await text("coverage/x.json"), await text("dump.json")]).toEqual(["theirs", "theirs"]);
  // What git ignores here is refused, whether it is there or not: the machine should have left it out.
  expect([await Bun.file(`${dir}/new.db`).exists(), await Bun.file(`${dir}/local.db.from-heatpipe`).exists()]).toEqual([
    false,
    false,
  ]);
  expect(notes.length).toBe(3);
});

test("a link among the changes can't lead out of what was sent", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "sub/b.txt": "b\n" });
  await write(dir, { "deep/er/c.txt": "c\n" });
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const { put, notes } = receiver([], [sent], Date.now(), { within: [dir] });
  await put(link(`${dir}/sub/ok`, "../a.txt"));
  await put(link(`${dir}/abs-ok`, `${dir}/sub`));
  await symlink("..", `${dir}/deep/er/up`); // (a person's own)
  await symlink("/etc", `${dir}/deep/etc`);
  const bad = [
    ...["/etc/passwd", "../../x", "../.git/config", `${dir}/.git`, "../deep/etc/passwd", "../deep/etc"],
    // By its text this one stays inside, but the system goes on from where the link leads.
    ...["../deep/er/up/../../x", "../deep/er/up/../../../x", "ok/../../../x"],
    ...["later/../../../x", "later/../b.txt"], // (what is on the way may become a link afterwards)
    ...["", "a\0b"],
  ];
  for (const [i, to] of bad.entries()) await put(link(`${dir}/sub/bad${i}`, to));
  expect((await readdir(`${dir}/sub`)).sort()).toEqual(["b.txt", "ok"]);
  expect(notes.length).toBe(bad.length);
  await put(link(`${dir}/sub/to-link`, "../deep/er/up/er"));
  expect(await realpath(`${dir}/sub/to-link`)).toBe(await realpath(`${dir}/deep/er`));
});

test("a link among the changes can't lead to what the machine may not write itself", async () => {
  // Whoever types the link's name next would name what it leads to, and what is named may be written.
  const dir = await tempRepo({
    "a.txt": "a\n",
    "src/a.ts": "a\n",
    "package.json": "{}\n",
    ".gitignore": "*.db\ncov/\n",
  });
  await write(dir, { "local.db": "mine\n", "notes.md": "mine\n", "cov/x.json": "x\n", ".husky/pre-commit": "mine\n" });
  await symlink("../package.json", `${dir}/src/own`); // (a person's own)
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir(), exclude: ["/notes.md"] });
  const o = { within: [dir], brings: ["cov/"], starts: ["scripts"] };
  const { put, notes } = receiver([`${dir}/film.mp4`], [sent], Date.now(), o);
  const never = ["../package.json", "../.husky/pre-commit", "../.husky", "../local.db", "../new.db", "../notes.md"];
  never.push("../scripts/run.sh", "own", "../.env", "../node_modules/x", "../heatpipe.toml");
  for (const [i, to] of never.entries()) await put(link(`${dir}/src/bad${i}`, to));
  expect((await readdir(`${dir}/src`)).sort()).toEqual(["a.ts", "own"]);
  expect(notes.length).toBe(never.length);
  for (const [i, to] of ["../a.txt", "a.ts", "new.ts", "..", "../cov/x.json", "../film.mp4"].entries())
    await put(link(`${dir}/src/ok${i}`, to));
  expect((await readdir(`${dir}/src`)).length).toBe(8);
});

test("a link to a folder is taken only if something of that folder was sent, or came in this run", async () => {
  // Git calls none of these ignored, only what is in them. A command that names the link would take all of it along.
  const dir = await tempRepo({ "src/a.ts": "a\n", "docs/a.md": "a\n", ".gitignore": "*.db\nlogs/*.log\n" });
  await write(dir, {
    "data/customers.db": "mine\n",
    "logs/today.log": "mine\n",
    "own/plan.md": "mine\n",
    "docs/x.db": "",
  });
  await mkdir(`${dir}/empty`);
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir(), exclude: ["/own/"] });
  const { put, notes } = receiver([], [sent], Date.now(), { within: [dir] });
  for (const [i, to] of ["../data", "../logs", "../own", "../empty", "../data/"].entries())
    await put(link(`${dir}/src/bad${i}`, to));
  expect([(await readdir(`${dir}/src`)).length, notes.length]).toEqual([1, 5]);
  await put(file(`${dir}/build/new.txt`));
  for (const [i, to] of ["../docs", "..", "../build", "../src"].entries()) await put(link(`${dir}/src/ok${i}`, to));
  expect([(await readdir(`${dir}/src`)).length, notes.length]).toEqual([5, 5]);
});

test("of a folder that was asked for by hand, a link that leads elsewhere is left out, and the rest comes", async () => {
  const dir = await tempRepo({ "src/a.ts": "a\n", "package.json": "{}\n", ".gitignore": "dist/\n" });
  const home = await tempDir({ ".bashrc": "mine\n" });
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const { put, notes, failed } = start([`${dir}/dist`, `${dir}/report.txt`], [sent]);
  await put(link(`${dir}/report.txt`, `${home}/.bashrc`));
  await put(link(`${dir}/dist/out`, "/usr/bin/env"));
  await put(link(`${dir}/dist/pkg`, "../package.json"));
  await put(link(`${dir}/dist/src`, "../src/a.ts"));
  await put(link(`${dir}/dist/latest`, "v2"));
  await put(file(`${dir}/dist/v2`, "2"));
  expect((await readdir(`${dir}/dist`)).sort()).toEqual(["latest", "src", "v2"]);
  expect([await Bun.file(`${dir}/report.txt`).exists(), notes.length, failed.length]).toEqual([false, 3, 0]);
});

test("what nobody asked for comes only up to a limit, whatever the machine says about it", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", ".gitignore": "*.log\n" });
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const { put, notes } = receiver([`${dir}/film.mp4`], [sent], Date.now(), { within: [dir], maxBytes: 10 });
  await put(file(`${dir}/film.mp4`, "as large as it is"));
  await put(file(`${dir}/one.txt`, "123456"));
  await put(file(`${dir}/two.txt`, "123", 0o644, true));
  await put(file(`${dir}/two.txt`, "456789"));
  await put(file(`${dir}/three.txt`, "1"));
  // A name with a zero byte in it would put git's answers out of step.
  await put(file(`${dir}/x\0y.log`));
  await put(file(`${dir}/z.log`));
  expect((await readdir(dir)).sort()).toEqual([".git", ".gitignore", "a.txt", "film.mp4", "one.txt"]);
  expect(notes.length).toBe(4);
});

test("of an output that becomes many files, only those are taken as asked for", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", ".gitignore": "out/\n" });
  await write(dir, { "out/film.mp4": "another film\n", "out/0001.png": "old\n" });
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir() });
  await later();
  const only = new Map([[`${dir}/out`, [/^\d+\.png$/]]]);
  const { put, notes } = receiver([`${dir}/out`], [sent], Date.now(), { within: [dir], only });
  for (const f of ["0001.png", "0002.png", "film.mp4", "sub/0001.png"]) await put(file(`${dir}/out/${f}`, "theirs\n"));
  const text = (f: string) => Bun.file(`${dir}/out/${f}`).text();
  expect([await text("0001.png"), await text("0002.png")]).toEqual(["theirs\n", "theirs\n"]);
  expect([await text("film.mp4"), (await readdir(`${dir}/out`)).length, notes.length]).toEqual([
    "another film\n",
    3,
    2,
  ]);
});

test("a file that can't be written here is named, and those after it come", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "shut/b.txt": "b\n" });
  const sent = await takeSnapshot(dir, { stateRoot: await tempDir() });
  await chmod(`${dir}/shut`, 0o555);
  const { put, notes, failed } = receiver([], [sent], Date.now(), { within: [dir] });
  await put(file(`${dir}/shut/new.txt`));
  await put(file(`${dir}/after.txt`, "after"));
  await chmod(`${dir}/shut`, 0o755);
  expect([failed.length, notes.length, await Bun.file(`${dir}/after.txt`).text()]).toEqual([1, 0, "after"]);
  expect(failed[0]).toContain("shut/new.txt");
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
