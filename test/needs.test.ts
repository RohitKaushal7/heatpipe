import { expect, test } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import path from "node:path";
import { ignoredBut, whatItNames } from "../src/laptop/named.ts";
import { setForIt } from "../src/laptop/variables.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

test("variables that were set for a command, or changed, are told from the ones that were there", () => {
  const known = " HOME:10 EDITOR:4 CI=1 EMPTY= ";
  const base = { HOME: "/home/some", EDITOR: "nvim", CI: "1", EMPTY: "" };
  expect(setForIt(base, known)).toEqual([]);
  expect(setForIt({ ...base, SLOW_TESTS: "1" }, known)).toEqual(["SLOW_TESTS"]);
  expect(setForIt({ ...base, CI: "0", EDITOR: "vi" }, known)).toEqual(["CI", "EDITOR"]);
  expect(setForIt({ ...base, EDITOR: "" }, known)).toEqual(["EDITOR"]);
  const { EDITOR: _, ...without } = base;
  expect(setForIt(without, known)).toEqual(["EDITOR"]); // (taken away for it)
});

test("what shells, git, mise and heatpipe itself change isn't counted", () => {
  const theirs = {
    ...{ PATH: "x", PWD: "/a", OLDPWD: "/b", SHLVL: "3", _: "/bin/x", LINES: "3", COLUMNS: "4", TERM: "dumb" },
    ...{
      GIT_DIR: ".git",
      GIT_AUTHOR_NAME: "x",
      MISE_SHELL: "bash",
      __MISE_DIFF: "x",
      HEATPIPE: "on",
      HEATPIPE_KNOWN: "",
    },
    ...{ TZ: "UTC", LANG: "C", LC_ALL: "C" }, // (these go along with every run)
    ...{ HUSKY: "1", GOROOT: "/x", GOBIN: "/x", CARGO_HOME: "/x", RUSTUP_TOOLCHAIN: "x", VIRTUAL_ENV: "/x" },
  };
  expect(setForIt(theirs, " ")).toEqual([]);
});

test("without the hook's word nobody can tell, so every variable counts", () => {
  expect(setForIt({ HOME: "/h", PATH: "x" }, undefined)).toEqual(["HOME"]);
});

test("input: a file or a pipe is meant for the command; a terminal, /dev/null, a socket and none aren't", async () => {
  const dir = await tempDir({ "list.txt": "a\nb\n" });
  const file = path.resolve(import.meta.dir, "../src/laptop/variables.ts");
  await write(dir, { "ask.ts": `import { inputOf } from ${JSON.stringify(file)}; console.log(inputOf());` });
  const ask = `'${process.execPath}' ask.ts`;
  const said = (script: string) => sh(dir, "bash", "-c", script);
  expect(said(`${ask} < /dev/null`)).toBe("none");
  expect(said(`${ask} <&-`)).toBe("none");
  expect(said(`${ask} < list.txt`)).toBe("given");
  expect(said(`echo x | ${ask}`)).toBe("given");
  expect(said(`cat list.txt | while read f; do ${ask}; break; done`)).toBe("given");
  expect(said(`for f in a; do ${ask} < /dev/null; done`)).toBe("none");
  // An agent that gives all of its commands a pipe, or a socket, which none of them asked for.
  const own = async (stdin: "pipe" | "socket") => {
    let seen = "";
    if (stdin === "pipe") {
      const p = Bun.spawn(["setsid", "--wait", "bash", "-c", `${ask}; true`], {
        cwd: dir,
        stdin: "pipe",
        stdout: "pipe",
      });
      seen = await new Response(p.stdout).text();
      p.stdin.end();
    } else {
      const { spawn } = await import("node:child_process");
      const p = spawn("setsid", ["--wait", "bash", "-c", `${ask}; true`], { cwd: dir });
      for await (const chunk of p.stdout) seen += chunk;
      p.stdin.end();
    }
    return seen.trim();
  };
  expect(await own("pipe")).toBe("none");
  expect(await own("socket")).toBe("none");
  let seen = "";
  const t = Bun.spawn(["bash", "-c", ask], {
    cwd: dir,
    terminal: {
      data(_, b) {
        seen += Buffer.from(b).toString();
      },
    },
  });
  await t.exited;
  expect(seen.trim()).toBe("none");
});

/** A project, an agent's folder that its account lists, and somebody's own files. */
async function place() {
  const repo = await realpath(
    await tempRepo({ "src/a.test.ts": "", "x y.json": "", ".env.example": "", ".gitignore": "out/\n.env\n" }),
  );
  const [scratch, home] = await Promise.all([
    tempDir({ "s.mts": "", "in/b.mp4": "" }),
    tempDir({ "v.mp4": "", "f.ttf": "" }),
  ]);
  await write(repo, { "out/clip.mp4": "", ".env": "", "node_modules/x/bin/x.js": "", "out/seq/0001.png": "" });
  const go = (argv: string[], o: { cwd?: string; ffmpeg?: boolean } = {}) =>
    whatItNames(argv, {
      ...{ cwd: path.join(repo, o.cwd ?? ""), root: repo, accountFolders: [scratch], packages: ["**/vendor"] },
      isFfmpeg: o.ffmpeg ?? false,
    });
  return { repo, scratch, home, go, ffmpeg: (...a: string[]) => go(["ffmpeg", ...a], { ffmpeg: true }) };
}
const nothing = { inside: [], folders: [], outs: [], refused: null };

test("files in the project are found from the folder the command was typed in", async () => {
  const { go, repo } = await place();
  expect((await go(["pnpm", "test", "src/a.test.ts"])).inside).toEqual(["src/a.test.ts"]);
  expect((await go(["pnpm", "test", "a.test.ts"], { cwd: "src" })).inside).toEqual(["src/a.test.ts"]);
  expect((await go(["pnpm", "test", "../x y.json", "--config=../x y.json"], { cwd: "src" })).inside).toEqual([
    "x y.json",
  ]);
  expect((await go(["tsc", "-p", path.join(repo, "src")])).inside).toEqual(["src"]);
  expect((await go(["node", "out/clip.mp4"])).inside).toEqual(["out/clip.mp4"]);
});

test("what isn't a path, or comes with the packages, is nothing", async () => {
  const { go } = await place();
  await mkdir(path.join((await place()).repo, "vendor"), { recursive: true });
  const words = [
    "test",
    "https://example.com/a/b.json",
    "src/**/*.ts",
    "1920:-2",
    "@a/b",
    "--reporter=dot",
    "-t",
    "adds a/b",
    "",
    ".",
  ];
  expect(await go(["pnpm", ...words])).toEqual({ ...nothing, inside: [] });
  expect(await go(["node", "node_modules/x/bin/x.js", "./node_modules/.bin/tsc", "/dev/null"])).toEqual(nothing);
});

test("a file outside goes along with its folder if the account lists that, and else the command stays", async () => {
  const { go, scratch, home } = await place();
  expect(await go(["node", `${scratch}/s.mts`])).toEqual({ ...nothing, folders: [scratch] });
  expect((await go(["node", `${scratch}/s.mts`, `${scratch}/in/b.mp4`, `${scratch}/in`])).folders).toEqual([scratch]);
  expect((await go(["node", `${scratch}/in/b.mp4`])).folders).toEqual([`${scratch}/in`]);
  expect((await go(["node", `${home}/v.mp4`])).refused).toContain(`${home}/v.mp4`);
  expect((await go(["node", "/dev/fd/63"])).refused).toContain("/dev/fd/63");
  expect((await go(["node", "/usr"])).refused).toContain("/usr");
});

test("a folder that holds the project itself doesn't go along", async () => {
  const { repo } = await place();
  const above = path.dirname(repo);
  await write(above, { "beside.json": "" });
  const o = { cwd: repo, root: repo, accountFolders: [above], packages: [], isFfmpeg: false };
  expect((await whatItNames(["node", "../beside.json"], o)).refused).toContain("beside.json");
});

test("a link is what it leads to", async () => {
  const { go, repo, scratch } = await place();
  await symlink(scratch, path.join(repo, "link"));
  expect(await go(["node", "link/s.mts"])).toEqual({ ...nothing, folders: [scratch] });
  const other = path.join(await tempDir(), "to-repo");
  await symlink(repo, other);
  expect((await go(["node", `${other}/src/a.test.ts`])).inside).toEqual(["src/a.test.ts"]);
});

test("a secret keeps the command here, unless git has it anyway", async () => {
  const { go } = await place();
  expect((await go(["node", "--env-file=.env"])).refused).toContain(".env");
  expect((await go(["node", ".env.example"])).inside).toEqual([".env.example"]);
});

test("what isn't there yet is an output, where a run can write", async () => {
  const { go, repo, scratch, home } = await place();
  expect((await go(["node", "x.js", "--outfile=out/new.json"])).outs).toContain(path.join(repo, "out/new.json"));
  expect(await go(["node", `${scratch}/in/new.json`])).toEqual({
    ...nothing,
    folders: [`${scratch}/in`],
    outs: [`${scratch}/in/new.json`],
  });
  expect((await go(["node", "/tmp/heatpipe-not-there.json"])).outs).toEqual(["/tmp/heatpipe-not-there.json"]);
  expect((await go(["node", `/usr/new.json`])).refused).toContain("/usr/new.json");
  expect((await go(["node", `${home}/no/such/folder.json`])).refused).toBeNull(); // (it can't be a path here either)
});

test("ffmpeg: its inputs, its last word, and what its lists, sequences and filters name", async () => {
  const { ffmpeg, repo, scratch, home } = await place();
  const out = path.join(repo, "out/clip.mp4");
  expect(await ffmpeg("-y", "-i", `${scratch}/in/b.mp4`, "out/clip.mp4")).toEqual({
    ...nothing,
    folders: [`${scratch}/in`],
    outs: [out],
  });
  expect((await ffmpeg("-i", "out/clip.mp4", "-f", "null", "-")).outs).toEqual([]);
  expect((await ffmpeg("-i", "out/clip.mp4", "/usr/new.mp4")).refused).toContain("/usr/new.mp4");
  expect((await ffmpeg("-i", "out/seq/%04d.png", "a.mp4")).inside).toEqual(["out/seq"]);
  expect((await ffmpeg("-pattern_type", "glob", "-i", "out/seq/*.png", "a.mp4")).inside).toEqual(["out/seq"]);
  expect((await ffmpeg("-i", "concat:out/clip.mp4|out/seq/0001.png", "a.mp4")).inside).toEqual([
    "out/clip.mp4",
    "out/seq/0001.png",
  ]);
  await write(repo, { "out/list.txt": `file 'clip.mp4'\nfile '${scratch}/in/b.mp4'\nduration 2\n` });
  expect(await ffmpeg("-f", "concat", "-safe", "0", "-i", "out/list.txt", "a.mp4")).toEqual({
    ...{
      inside: ["out/list.txt", "out/clip.mp4"],
      folders: [`${scratch}/in`],
      outs: [path.join(repo, "a.mp4")],
      refused: null,
    },
  });
  const filter = `[0:v]scale=1280:-2,drawtext=fontfile=${home}/f.ttf:text='a'[v]`;
  expect((await ffmpeg("-i", "out/clip.mp4", "-vf", filter, "a.mp4")).refused).toContain("f.ttf");
  expect((await ffmpeg("-i", "out/clip.mp4", "-vf", "subtitles=out/list.txt", "a.mp4")).inside).toContain(
    "out/list.txt",
  );
});

test("ignored files that a command could miss there are named, but not packages, caches and what is taken care of", async () => {
  const dir = await tempRepo({
    ".gitignore": "node_modules\nout/\n.cache\n*.gen.ts\n.env*\n",
    "p/a.ts": "a\n",
    "src/a.ts": "a\n",
  });
  const but = {
    packages: ["**/node_modules"],
    kept: [".cache", "~/x", "/tmp/y"],
    needs: [".env.test"],
    brings: ["out/"],
  };
  expect(await ignoredBut(dir, but)).toEqual([]);
  await write(dir, {
    ...{ "node_modules/x": "", "p/node_modules/y": "", "out/z": "", ".cache/c": "", ".env.test": "" },
    ...{ "src/client.gen.ts": "", ".env.local": "" },
  });
  expect(await ignoredBut(dir, but)).toEqual([".env.local", "src/client.gen.ts"]);
  expect(await ignoredBut(await tempDir({ "a.txt": "" }), but)).toEqual([]); // (without git there is nothing to ignore)
});

test("what a shell gives in place of a file, as <(…), keeps the command here, and so does a named pipe", async () => {
  const file = path.resolve(import.meta.dir, "../src/laptop/named.ts");
  const dir = await tempDir({
    "ask.ts": `import { whatItNames } from ${JSON.stringify(file)};
const o = { cwd: process.cwd(), root: process.cwd(), accountFolders: ["/"], packages: [], isFfmpeg: false };
console.log((await whatItNames(process.argv.slice(1), o)).refused);`,
  });
  const said = (script: string) => sh(dir, "bash", "-c", script);
  expect(said(`'${process.execPath}' ask.ts <(echo x)`)).toContain("/dev/fd/");
  expect(said(`mkfifo pipe; '${process.execPath}' ask.ts pipe`)).toContain("pipe");
});
