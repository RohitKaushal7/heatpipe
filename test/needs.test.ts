import { expect, test } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import path from "node:path";
import { ignoredBut, whatItNames } from "../src/laptop/named.ts";
import { placeAndLanguage, setForIt } from "../src/laptop/variables.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

test("variables that were set for a command, or changed, are told from the ones that were there", () => {
  const known = " HOME:10 EDITOR:4 FAST=1 EMPTY= ";
  const base = { HOME: "/home/some", EDITOR: "nvim", FAST: "1", EMPTY: "" };
  expect(setForIt(base, known)).toEqual([]);
  expect(setForIt({ ...base, SLOW_TESTS: "1" }, known)).toEqual(["SLOW_TESTS"]);
  expect(setForIt({ ...base, FAST: "0", EDITOR: "vi" }, known)).toEqual(["EDITOR", "FAST"]);
  expect(setForIt({ ...base, EDITOR: "" }, known)).toEqual(["EDITOR"]);
  const { EDITOR: _, ...without } = base;
  expect(setForIt(without, known)).toEqual(["EDITOR"]); // (taken away for it)
});

test("what shells, git, mise, agents and heatpipe itself change isn't counted", () => {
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
    ...{ TZ: "UTC", LANG: "C", LC_ALL: "C", CI: "1", NO_COLOR: "1", COLORTERM: "" }, // (these go along with every run)
    ...{ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", AI_AGENT: "x", CODEX_CI: "1", PAGER: "cat", GH_PAGER: "cat" },
    ...{
      CLAUDE_CODE_MESSAGING_TOKEN: "x",
      CLAUDE_EFFORT: "x",
      __CLAUDE_CC_COMMAND_TEXT: "x",
      T3CODE_THREAD_ID: "x",
      MCP_CONNECTION_NONBLOCKING: "0",
    },
    ...{ HUSKY: "1", GOROOT: "/x", GOBIN: "/x", CARGO_HOME: "/x", RUSTUP_TOOLCHAIN: "x", VIRTUAL_ENV: "/x" },
  };
  expect(setForIt(theirs, " ")).toEqual([]);
});

test("what looks like an agent's own but may be meant for the command does count", () => {
  const names = ["CLAUDE_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_MODEL", "CODEX_API_KEY", "MCP_SERVER_URL"];
  const more = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_SDK_DISABLED", "T3CODE_HOME", "XDG_CONFIG_HOME"];
  const all = [...names, ...more];
  expect(setForIt(Object.fromEntries(all.map((n) => [n, "x"])), " ")).toEqual(all.toSorted());
});

test("what goes along with every run is what the laptop has, also when that is empty", () => {
  const env = {
    CLAUDECODE: "1",
    CI: "",
    COLUMNS: "200",
    TERM: "dumb",
    LANG: "de_DE.UTF-8",
    API_KEY: "x",
    GIT_DIR: ".git",
  };
  const { TZ, ...rest } = placeAndLanguage(env);
  expect(rest).toEqual({ CLAUDECODE: "1", CI: "", COLUMNS: "200", TERM: "dumb", LANG: "de_DE.UTF-8" });
  expect(TZ).toBeTruthy();
  expect(placeAndLanguage({ TZ: "" }).TZ).toBe(""); // (which is UTC)
});

test("without the hook's word nobody can tell, so every variable counts", () => {
  expect(setForIt({ HOME: "/h", PATH: "x" }, undefined)).toEqual(["HOME"]);
});

test("input: a file, a pipe or a socket is meant for the command; a terminal, /dev/null, none and what all commands have aren't", async () => {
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
  // A program that starts it with something to read, as Node.js does: that is a socket.
  await write(dir, {
    "start.mjs": `import { spawn } from "node:child_process";
      const p = spawn(${JSON.stringify(process.execPath)}, ["ask.ts"], { stdio: ["pipe", "inherit", "inherit"] });
      p.stdin.on("error", () => {}).end("x");`,
  });
  expect(said(`'${process.execPath}' start.mjs`)).toBe("given");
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
  const ours = new Set<string>(); // (what heatpipe wrote, as a machine had sent it)
  const go = (argv: string[], o: { cwd?: string; ffmpeg?: boolean } = {}) =>
    whatItNames(argv, {
      ...{ cwd: path.join(repo, o.cwd ?? ""), root: repo, accountFolders: [scratch], packages: ["**/vendor"] },
      isFfmpeg: o.ffmpeg ?? false,
      isOurs: async (file) => ours.has(file),
    });
  return { ours, repo, scratch, home, go, ffmpeg: (...a: string[]) => go(["ffmpeg", ...a], { ffmpeg: true }) };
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
  expect(await go(["node", "link/s.mts"])).toEqual({ ...nothing, inside: ["link"], folders: [scratch] });
  const other = path.join(await tempDir(), "to-repo");
  await symlink(repo, other);
  expect((await go(["node", `${other}/src/a.test.ts`])).inside).toEqual(["src/a.test.ts"]);
});

test("a link that git ignores goes along itself as well, since the command goes by its name", async () => {
  const { go, repo, scratch } = await place();
  await write(repo, { ".gitignore": "out/\n.env\nmine\nmine.txt\n", "src/b.txt": "" });
  await symlink("src/b.txt", path.join(repo, "mine.txt"));
  await symlink(`${scratch}/in`, path.join(repo, "mine"));
  await symlink("../mine.txt", path.join(repo, "src/twice.txt"));
  await symlink("out/seq", path.join(repo, "to-out"));
  const twice = await go(["node", "src/twice.txt", "src/a.test.ts"]);
  expect(twice.inside).toEqual(["src/twice.txt", "mine.txt", "src/b.txt", "src/a.test.ts"]);
  expect(twice.overLink).toEqual(["mine.txt", "src/b.txt"]); // (nobody wrote these names)
  expect((await go(["node", "mine.txt", "src/b.txt"])).overLink).toBeUndefined();
  expect(await go(["node", "to-out/new.json"])).toEqual({
    ...{ ...nothing, inside: ["to-out"], outs: [path.join(repo, "out/seq/new.json")] },
  });
  expect(await go(["node", "mine.txt"])).toEqual({
    ...nothing,
    inside: ["mine.txt", "src/b.txt"],
    overLink: ["src/b.txt"],
  });
  expect(await go(["node", "../mine/b.mp4"], { cwd: "src" })).toEqual({
    ...{ ...nothing, inside: ["mine"], folders: [`${scratch}/in`] },
  });
});

test("over a link or a list that came from a machine nothing goes along: it could lead to anything of yours", async () => {
  const { go, ffmpeg, ours, repo, scratch } = await place();
  await write(repo, { "list.txt": "file 'out/clip.mp4'\n" });
  await symlink("../out", path.join(repo, "src/planted"));
  await symlink(path.join(repo, "out/clip.mp4"), path.join(scratch, "planted.mp4"));
  const all = async () => [
    await go(["node", "src/planted"]),
    await go(["node", "src/planted/clip.mp4"]),
    await go(["node", "src/planted/new.json"]),
    await go(["node", `${scratch}/planted.mp4`]),
    await ffmpeg("-f", "concat", "-i", "list.txt", "new.mp4"),
  ];
  for (const named of await all()) expect(named.refused).toBeNull(); // (a person's own)
  for (const f of ["src/planted", "list.txt"]) ours.add(path.join(repo, f));
  ours.add(path.join(scratch, "planted.mp4"));
  for (const named of await all())
    expect(named.refused).toMatch(/(planted|planted\.mp4|list\.txt) came from a machine/);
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
      overLink: ["out/clip.mp4"], // (nobody typed it)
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

test("ffmpeg: where it would ask before it replaces a file, it stays here", async () => {
  const { ffmpeg, repo } = await place();
  expect((await ffmpeg("-i", "src/a.test.ts", "out/clip.mp4")).refused).toContain("out/clip.mp4 already exists");
  expect((await ffmpeg("-n", "-i", "src/a.test.ts", "out/clip.mp4")).refused).toContain("already exists");
  for (const flag of ["-y", "-nostdin"]) {
    const { refused, outs } = await ffmpeg("-i", "src/a.test.ts", flag, "out/clip.mp4");
    expect([flag, refused === null, outs]).toEqual([
      flag,
      flag === "-y",
      flag === "-y" ? [path.join(repo, "out/clip.mp4")] : [],
    ]);
  }
});

test("ffmpeg: of an output that becomes many files, the folder comes back", async () => {
  const { ffmpeg, repo, scratch } = await place();
  const folder = path.join(repo, "out/seq");
  for (const [word, name, yes, no] of [
    ["out/seq/%04d.png", "0001.png", "123456.png", "x0001.png"],
    ["out/seq/a.b-%d.png", "a.b-7.png", "a.b-07.png", "a+b-7.png"],
    ["out/seq/live.m3u8", "live.m3u8", "live12.ts", "other.mp4"],
    ["out/seq/live.mpd", "chunk-stream0-00001.m4s", "init-stream0.m4s", "other.m4s"],
  ] as const) {
    const { many, ...rest } = await ffmpeg("-i", "src/a.test.ts", word);
    expect([word, rest]).toEqual([word, { ...nothing, inside: ["src/a.test.ts"], outs: [folder] }]);
    expect(many!.map((m) => m.folder)).toEqual([folder]);
    expect([word, ...[name, yes, no].map((n) => many![0]!.name.test(n))]).toEqual([word, true, true, false]);
  }
  const parts = await ffmpeg("-i", "src/a.test.ts", "-hls_segment_filename", "out/seq/%d.ts", "out/a.m3u8");
  expect(parts.outs).toEqual([folder, path.join(repo, "out")]);
  expect((await ffmpeg("-i", "src/a.test.ts", `${scratch}/in/%d.png`)).folders).toEqual([`${scratch}/in`]);
  // Everything in these would be taken for one of them.
  expect((await ffmpeg("-i", "src/a.test.ts", "/tmp/%d.png")).refused).toContain("/tmp/%d.png");
  expect((await ffmpeg("-i", "src/a.test.ts", "%d.png")).outs).toEqual([]); // (what packages lists comes back anyway)
});

test("ffmpeg: a text in a font that is only known by its name keeps it here; one whose file goes along doesn't", async () => {
  const { ffmpeg, go, repo, scratch } = await place();
  await write(repo, {
    ...{ "fonts/My Font.ttf": "", "cap.srt": "1\n", "graph.txt": "[0:v]drawtext=text=a[v]", "plain.txt": "scale=2:2" },
    ...{ "text.svg": "<svg><text>a</text></svg>", "shape.svg": "<svg><path/></svg>" },
  });
  const film = async (...options: string[]) => (await ffmpeg("-i", "src/a.test.ts", ...options, "new.mp4")).font;
  for (const options of [
    ["-vf", "scale=2:2,drawtext=text='a'"],
    ["-vf", "drawtext=font=Poppins:text=a"],
    ["-vf", "drawtext=fontfile=no/such.ttf:text=a"],
    ["-vf", "subtitles=cap.srt"],
    ["-filter_complex", "[0:v]ass=cap.srt:fontsdir=fonts[v]"],
    ["-lavfi", "showcqt"],
    ["-filter_complex_script", "graph.txt"],
    ["-/filter_complex", "graph.txt"],
    ["-f", "lavfi", "-i", "color=c=red,drawtext=text=a"],
    ["-i", "text.svg"],
  ])
    expect([options, typeof (await film(...options))]).toEqual([options, "string"]);
  for (const options of [
    ["-vf", "drawtext=fontfile='fonts/My Font.ttf':text='drawtext in a text, subtitles too'"],
    ["-vf", "drawtext='fonts/My Font.ttf':text=a"],
    ["-vf", "scale=1280:-2", "-metadata", "title=drawtext=text=a"],
    ["-filter_complex_script", "plain.txt"],
    ["-lavfi", "showcqt=axis=0"],
    ["-i", "shape.svg"],
  ])
    expect([options, await film(...options)]).toEqual([options, undefined]);
  const named = await ffmpeg("-i", "src/a.test.ts", "-vf", "drawtext=fontfile='fonts/My Font.ttf':text=a", "new.mp4");
  expect(named.inside).toEqual(["src/a.test.ts", "fonts/My Font.ttf"]);
  expect((await ffmpeg("-i", "src/a.test.ts", "-filter_complex_script", "graph.txt", "new.mp4")).inside).toContain(
    "graph.txt",
  );
  // -f is for the next input alone.
  const second = await ffmpeg("-f", "lavfi", "-i", "anullsrc", "-i", "out/clip.mp4", "-shortest", "new.mp4");
  expect(second.inside).toEqual(["out/clip.mp4"]);
  // A source of ffmpeg's own isn't a file, and one that reads a film names it.
  const lavfi = await ffmpeg("-f", "lavfi", "-i", `movie=${scratch}/in/b.mp4,scale=2:2`, "new.mp4");
  expect([lavfi.folders, lavfi.refused]).toEqual([[`${scratch}/in`], null]);
  expect((await ffmpeg("-i", "src/a.test.ts", "-lavfi", "psnr=stats_file=out/psnr.log", "new.mp4")).outs).toContain(
    path.join(repo, "out/psnr.log"),
  );
  expect((await go(["node", "drawtext=text=a"])).font).toBeUndefined();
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
