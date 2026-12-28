import { beforeAll, expect, test } from "bun:test";
import { chmod, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { sh, tempDir, tempRepo, write } from "../fixtures.ts";
import { type Machine, startMachine } from "./machine.ts";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
let m: Machine;
let env: Record<string, string>;
let scratch: string;
beforeAll(async () => {
  m = await startMachine();
  scratch = await tempDir();
  const config = await tempDir({
    "config.toml": `[accounts.work]\nhost = "${m.host}"\nssh_config = "${m.sshConfig}"\nowners = ["acme"]\nfolders = ["${scratch}"]\n`,
    "projects/app.toml": `repo = "github.com/acme/app"\nenv = ["PASS_ME"]\nexclude = ["/dump.json"]\n[base]\ninstall = "mkdir -p node_modules; echo installed > node_modules/i"\npackages = ["node_modules"]\n`,
  });
  env = { HEATPIPE_CONFIG: config, HEATPIPE_STATE: await tempDir(), HEATPIPE_SOCKETS: path.join(await tempDir(), "s") };
}, 300_000);

async function heatpipe(
  cwd: string,
  args: string[],
  o: { stdin?: string; env?: Record<string, string>; kill?: string } = {},
) {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    cwd,
    env: { ...process.env, ...env, ...o.env },
    stdin: o.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}
const repo = async (files: Record<string, string>) => {
  const dir = await tempRepo({ ".gitignore": "node_modules\n", ...files });
  sh(dir, "git", "remote", "add", "origin", "git@github.com:acme/app.git");
  sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  return dir;
};

test("heatpipe run prints the edit, and nothing of its own on stdout", async () => {
  const dir = await repo({ "a.txt": "a\n", "sub/b.txt": "b\n" });
  await write(dir, { "a.txt": "edited\n" });
  expect(await heatpipe(path.join(dir, "sub"), ["run", "--", "sh", "-c", "cat ../a.txt b.txt; exit 3"])).toMatchObject({
    code: 3,
    stdout: "edited\nb\n",
  });
  expect((await heatpipe(dir, ["run", "cat", "a.txt"])).stdout).toBe("edited\n"); // "--" can be left out
});

test("paths in the output are the laptop's, unless --raw", async () => {
  const dir = await repo({ "a.txt": "a\n" });
  const pwd = ["sh", "-c", "pwd; pwd >&2"];
  expect(await heatpipe(dir, ["run", "--", ...pwd])).toMatchObject({
    stdout: `${dir}\n`,
    stderr: expect.stringContaining(`${dir}\n`),
  });
  expect((await heatpipe(dir, ["run", "--raw", "--", ...pwd])).stdout).toBe("/w/app\n");
});

test("base build, then runs start from it", async () => {
  const dir = await repo({ "a.txt": "a\n" });
  const built = await heatpipe(dir, ["base", "build"]);
  expect([built.code, built.stdout]).toEqual([0, ""]);
  expect(built.stderr).toContain("base");
  const r = await heatpipe(dir, ["run", "--", "cat", "node_modules/i"]);
  expect(r.stdout).toBe("installed\n");
  expect(r.stderr).not.toContain("install");
});

test("--out brings a file and a folder back, exec bits kept", async () => {
  const dir = path.join(scratch, "film");
  await write(dir, {
    "make.sh":
      "mkdir -p frames\necho 1 > frames/1\necho '#!/bin/sh' > run\nchmod +x run\nhead -c 9000000 /dev/zero > film.mp4\n",
  });
  const r = await heatpipe(dir, [
    "run",
    "--out",
    "film.mp4",
    "--out",
    "frames",
    "--out",
    path.join(dir, "run"),
    "--",
    "sh",
    "make.sh",
  ]);
  expect(r).toMatchObject({ code: 0, stdout: "" });
  expect((await stat(path.join(dir, "film.mp4"))).size).toBe(9_000_000);
  expect(await Bun.file(path.join(dir, "frames/1")).text()).toBe("1\n");
  expect((await stat(path.join(dir, "run"))).mode & 0o111).toBe(0o111);
});

test("--out for something that wasn't made says so and keeps the command's exit code", async () => {
  const dir = path.join(scratch, "none");
  await write(dir, { "a.txt": "a\n" });
  const r = await heatpipe(dir, ["run", "--out", "nothing.mp4", "--", "sh", "-c", "exit 4"]);
  expect(r.code).toBe(4);
  expect(r.stderr).toContain("nothing.mp4");
});

test("--with sends another folder of the same account, and refuses one of nobody's", async () => {
  const dir = await repo({ "a.txt": "a\n" });
  const other = path.join(scratch, "other");
  await write(other, { "tool.sh": "echo tool; cat a.txt\n" });
  expect((await heatpipe(dir, ["run", "--with", other, "--", "sh", `${other}/tool.sh`])).stdout).toBe("tool\na\n");
  const private_ = await tempDir({ "diary.txt": "x\n" });
  const r = await heatpipe(dir, ["run", "--with", private_, "--", "echo", "ran"]);
  expect([r.code, r.stdout]).toEqual([125, ""]);
  expect(r.stderr).toContain("No account may run");
});

test("files that were left out are named once", async () => {
  const dir = await repo({ "a.txt": "a\n" });
  await write(dir, { ".env": "SECRET=1\n", "dump.json": "x\n" });
  const first = await heatpipe(dir, ["run", "--", "ls", "-A"]);
  expect(first.stdout).not.toContain(".env");
  expect(first.stderr).toContain(".env, dump.json");
  expect((await heatpipe(dir, ["run", "--", "true"])).stderr).toBe("");
});

test("only the environment the config names is passed on", async () => {
  const dir = await repo({ "a.txt": "a\n" });
  const r = await heatpipe(dir, ["run", "--", "env"], { env: { PASS_ME: "passed", KEEP_ME: "private" } });
  expect(r.stdout).toContain("PASS_ME=passed\n");
  expect(r.stdout).not.toContain("KEEP_ME");
});

test("stdin is passed on", async () => {
  const dir = path.join(scratch, "in");
  await write(dir, { "a.txt": "a\n" });
  expect((await heatpipe(dir, ["run", "--", "wc", "-l"], { stdin: "1\n2\n3\n" })).stdout).toBe("3\n");
});

test("a reader that stops early ends the run quietly", async () => {
  const dir = path.join(scratch, "head");
  await write(dir, { "a.txt": "a\n" });
  await chmod(CLI, 0o755);
  const r = Bun.spawnSync(["sh", "-c", `bun ${CLI} run -- yes | head -2`], {
    cwd: dir,
    env: { ...process.env, ...env },
  });
  expect([r.stdout.toString(), r.stderr.toString()]).toEqual(["y\ny\n", ""]);
});

test("Ctrl-C reaches the command, and its exit code comes back", async () => {
  const dir = path.join(scratch, "int");
  await write(dir, { "a.txt": "a\n" });
  const proc = Bun.spawn(
    ["bun", CLI, "run", "--", "sh", "-c", "trap 'echo bye; exit 9' INT; echo ready; sleep 3044 & wait"],
    {
      cwd: dir,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let text = "";
  for await (const chunk of proc.stdout) {
    text += Buffer.from(chunk).toString();
    if (text === "ready\n") proc.kill("SIGINT");
  }
  expect([text, await proc.exited]).toEqual(["ready\nbye\n", 9]);
});

test("--timing says where the time went, on one line of stderr", async () => {
  const dir = path.join(scratch, "time");
  await write(dir, { "a.txt": "a\n" });
  const r = await heatpipe(dir, ["run", "--timing", "--", "true"]);
  expect(r.stderr).toMatch(
    /^heatpipe: snapshot \d+ ms, connect \d+ ms, .*verify \d+ ms, command \d+ ms, total \d+ ms\n$/,
  );
});

test("mistakes in how it's called are explained, with exit code 125", async () => {
  for (const [args, want] of [
    [[], "heatpipe run"],
    [["run"], "What should it run?"],
    [["run", "--nope", "--", "x"], "--nope"],
    [["run", "--cpus", "many", "--", "x"], "--cpus"],
  ] as const) {
    const r = await heatpipe(scratch, [...args]);
    expect([r.code, r.stdout]).toEqual([125, ""]);
    expect(r.stderr).toContain(want);
  }
});

// From here: what the first review found.

test("Ctrl-C in a terminal, which reaches every process in the group, still lets the command clean up", async () => {
  const dir = path.join(scratch, "group");
  await write(dir, { "a.txt": "a\n" });
  const script = "trap 'echo saved > out.txt; echo bye; exit 9' INT; echo ready; sleep 3066 & wait";
  const proc = Bun.spawn(["bun", CLI, "run", "--out", "out.txt", "--", "sh", "-c", script], {
    cwd: dir,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  let text = "";
  for await (const chunk of proc.stdout) {
    text += Buffer.from(chunk).toString();
    if (text === "ready\n") process.kill(-proc.pid, "SIGINT");
  }
  expect([text, await proc.exited]).toEqual(["ready\nbye\n", 9]);
  expect(await Bun.file(path.join(dir, "out.txt")).text()).toBe("saved\n");
});

test("--out . leaves the repo's own .git and newer edits alone", async () => {
  const dir = await repo({ "a.txt": "a\n", "notes.md": "old\n" });
  const head = sh(dir, "git", "rev-parse", "HEAD");
  const running = heatpipe(dir, [
    "run",
    "--out",
    ".",
    "--",
    "sh",
    "-c",
    "sleep 1; echo made > made.txt; echo from-run >> notes.md",
  ]);
  await Bun.sleep(900);
  await write(dir, { "notes.md": "my newer words\n", "a.txt": "edited meanwhile\n" });
  const r = await running;
  expect(r.code).toBe(0);
  expect(r.stderr).toContain("notes.md");
  expect(await Bun.file(path.join(dir, "made.txt")).text()).toBe("made\n");
  expect(await Bun.file(path.join(dir, "notes.md")).text()).toBe("my newer words\n");
  expect(await Bun.file(path.join(dir, "a.txt")).text()).toBe("edited meanwhile\n");
  expect([sh(dir, "git", "rev-parse", "HEAD"), sh(dir, "git", "config", "remote.origin.url")]).toEqual([
    head,
    "git@github.com:acme/app.git",
  ]);
});

test("--with a project's folder honours that project's excludes", async () => {
  const dir = path.join(scratch, "user");
  await write(dir, { "a.txt": "a\n" });
  const other = await repo({ "tools/x.js": "x\n" });
  await write(other, { "dump.json": "private\n", "tools/y.js": "y\n" });
  const r = await heatpipe(dir, ["run", "--with", other, "--", "sh", "-c", `ls ${other} ${other}/tools`]);
  expect(r.stdout).toContain("y.js");
  expect(r.stdout).not.toContain("dump.json");
});

test("one Ctrl-C while results are coming back stops at once and leaves no half files", async () => {
  const dir = path.join(scratch, "stop");
  await write(dir, { "a.txt": "a\n" });
  const make = "head -c 400000000 /dev/zero > big.bin";
  const proc = Bun.spawn(["bun", CLI, "run", "--out", "big.bin", "--", "sh", "-c", make], {
    cwd: dir,
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "ignore",
  });
  const half = async () => (await readdir(dir)).some((f) => f.startsWith(".heatpipe-"));
  while (!(await half())) await Bun.sleep(5);
  const start = Date.now();
  proc.kill("SIGINT");
  expect(await proc.exited).toBe(130);
  expect(Date.now() - start).toBeLessThan(1500);
  expect(await readdir(dir)).toEqual(["a.txt"]);
});

/** A run that has printed "up", and what its ssh connection can be found by. */
async function started(o: { env?: Record<string, string>; script: string; dir?: string }) {
  const dir = o.dir ?? (await repo({ "a.txt": "a\n" }));
  const sockets = path.join(await tempDir(), "s");
  const proc = Bun.spawn(["bun", CLI, "run", "--", "sh", "-c", o.script], {
    cwd: dir,
    env: { ...process.env, ...env, HEATPIPE_SOCKETS: sockets, ...o.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader();
  let stdout = "";
  const until = async (text: string) => {
    while (!stdout.includes(text)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`it ended before "${text}": ${stdout}`);
      stdout += Buffer.from(value).toString();
    }
  };
  const rest = async () => {
    for (let r = await reader.read(); !r.done; r = await reader.read()) stdout += Buffer.from(r.value).toString();
    return { code: await proc.exited, stdout, stderr: await stderr };
  };
  await until("up\n");
  return { proc, rest, until, cut: () => Bun.spawnSync(["pkill", "-9", "-f", "--", `-L ${sockets}/`]).exitCode };
}

test("the ssh connection dies during a run: the command goes on where it was, and nothing is missing", async () => {
  const r = await started({ script: "echo up; for i in 1 2 3 4 5 6 7 8; do sleep 0.2; echo $i; done; exit 3" });
  await r.until("2\n");
  expect(r.cut()).toBe(0);
  const end = await r.rest();
  expect(end).toMatchObject({ code: 3, stdout: "up\n1\n2\n3\n4\n5\n6\n7\n8\n" });
  expect(end.stderr).not.toContain("error");
});

test("a longer loss is said once, and so is the return", async () => {
  const config = await tempDir({ ssh: await Bun.file(m.sshConfig).text() });
  const accounts = `[accounts.work]\nhost = "${m.host}"\nssh_config = "${config}/ssh"\nowners = ["acme"]\n`;
  await write(config, { "config.toml": accounts });
  const r = await started({ env: { HEATPIPE_CONFIG: config }, script: "echo up; sleep 3; echo done" });
  await write(config, {
    ssh: (await Bun.file(m.sshConfig).text()).replace(/HostName \S+/, "HostName 127.0.0.1\n  Port 9"),
  });
  r.cut();
  await Bun.sleep(2500);
  await write(config, { ssh: await Bun.file(m.sshConfig).text() });
  const { stdout, stderr, code } = await r.rest();
  expect([code, stdout]).toEqual([0, "up\ndone\n"]);
  expect(stderr.match(/connection to the machine is gone/g)?.length).toBe(1);
  expect(stderr.match(/connected again/g)?.length).toBe(1);
});

test("when it stays away for longer than the machine waits, the command ends with 125 and says why", async () => {
  const config = await tempDir({ ssh: await Bun.file(m.sshConfig).text() });
  const accounts = `[accounts.work]\nhost = "${m.host}"\nssh_config = "${config}/ssh"\nowners = ["acme"]\n`;
  await write(config, { "config.toml": accounts });
  const times = { HEATPIPE_CONFIG: config, HEATPIPE_TIMES: JSON.stringify({ lost: 1500 }) };
  const r = await started({ env: times, script: "echo up; sleep 5" });
  await write(config, {
    ssh: (await Bun.file(m.sshConfig).text()).replace(/HostName \S+/, "HostName 127.0.0.1\n  Port 9"),
  });
  r.cut();
  const { stderr, code } = await r.rest();
  expect(code).toBe(125);
  expect(stderr).toContain(
    "The machine was given up an hour after your laptop left, and the result with it. Run it again.",
  );
});

test("Ctrl-C while the connection is away ends the command here at once", async () => {
  const config = await tempDir({ ssh: await Bun.file(m.sshConfig).text() });
  const accounts = `[accounts.work]\nhost = "${m.host}"\nssh_config = "${config}/ssh"\nowners = ["acme"]\n`;
  await write(config, { "config.toml": accounts });
  const r = await started({ env: { HEATPIPE_CONFIG: config }, script: "echo up; sleep 5" });
  await write(config, {
    ssh: (await Bun.file(m.sshConfig).text()).replace(/HostName \S+/, "HostName 127.0.0.1\n  Port 9"),
  });
  r.cut();
  await Bun.sleep(500);
  const start = Date.now();
  r.proc.kill("SIGINT");
  expect((await r.rest()).code).toBe(130);
  expect(Date.now() - start).toBeLessThan(1000);
});
