import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Status } from "../../src/laptop/messages.ts";
import { readOutput } from "../../src/laptop/output.ts";
import { sh, tempDir, write } from "../fixtures.ts";
import { byHand, closeLaptops, type Laptop, laptop, repo } from "./laptop.ts";
import { type Machine, startMachine } from "./machine.ts";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
let m: Machine;
let l: Laptop;
let env: Laptop["env"];
let scratch: string;
beforeAll(async () => {
  m = await startMachine();
  scratch = await tempDir();
  const files = {
    "config.toml": `[accounts.work]\nhost = "${m.host}"\nssh_config = "${m.sshConfig}"\nowners = ["acme"]\nfolders = ["${scratch}"]\n`,
    "projects/app.toml": `repo = "github.com/acme/app"\nenv = ["PASS_ME"]\nexclude = ["/dump.json"]\n[base]\ninstall = "mkdir -p node_modules; echo installed > node_modules/i"\npackages = ["node_modules"]\n`,
  };
  l = await laptop({ config: files["config.toml"] });
  await write(l.configDir, files);
  ({ env } = l);
}, 300_000);
afterAll(closeLaptops);

const heatpipe: Laptop["heatpipe"] = (...args) => l.heatpipe(...args);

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
  let isDone = false;
  const building = heatpipe(dir, ["base", "build"]).finally(() => {
    isDone = true;
  });
  // Whoever looks meanwhile sees what it is about: nothing is on its way anywhere.
  const seen = new Set<string>();
  while (!isDone) {
    const status = JSON.parse((await heatpipe(dir, ["status", "--json"])).stdout) as Status;
    for (const w of status.waiting ?? []) seen.add(`${w.command}, ${w.machine === null ? "no machine" : w.why}`);
  }
  expect([...seen].filter((x) => !x.endsWith("no machine"))).toEqual(["heatpipe base build, base"]);
  const built = await building;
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
  expect(r.stderr).toContain("No account lists");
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
    [["run"], "No command given"],
    [["run", "--nope", "--", "x"], "--nope"],
    [["run", "--cpus", "many", "--", "x"], "--cpus"],
  ] as const) {
    const r = await heatpipe(scratch, [...args]);
    expect([r.code, r.stdout]).toEqual([125, ""]);
    expect(r.stderr).toContain(want);
  }
});

test("--out for a place no run can write to is refused before anything runs", async () => {
  const dir = await repo({ "a.txt": "a\n", "sub/b.txt": "b\n" });
  const out = async (cwd: string, ...args: string[]) => {
    const r = await heatpipe(cwd, [
      "run",
      ...args,
      "--",
      "sh",
      "-c",
      "echo ran; echo x > /tmp/heatpipe-out-7341; echo x > ../up.txt",
    ]);
    await rm("/tmp/heatpipe-out-7341", { force: true });
    return r;
  };
  for (const far of ["/var/film.mp4", "../../../../../film.mp4", `${process.env.HOME}/film.mp4`]) {
    const r = await out(dir, "--out", far);
    expect([r.code, r.stdout, r.stderr]).toEqual([125, "", expect.stringContaining(path.resolve(dir, far))]);
  }
  for (const near of [["/tmp/heatpipe-out-7341"], ["../up.txt"]])
    expect(await out(path.join(dir, "sub"), "--out", ...near)).toMatchObject({ code: 0, stdout: "ran\n" });
  const film = path.join(scratch, "elsewhere");
  await write(film, { "a.txt": "a\n" });
  expect((await out(dir, "--with", film, "--out", path.join(film, "a.txt"))).stdout).toBe("ran\n");
});

test("started with & in a terminal it goes on, without the terminal's input", async () => {
  const dir = await repo({ "a.txt": "a\n" });
  let seen = "";
  const script = `set -m; '${process.execPath}' '${CLI}' run -- sh -c 'cat; echo done' & wait $!; echo "ended $?"`;
  const proc = Bun.spawn(["bash", "-c", script], {
    ...{ cwd: dir, env: env as Record<string, string> },
    terminal: {
      ...{ cols: 80, rows: 24 },
      data(_, bytes) {
        seen += Buffer.from(bytes).toString();
      },
    },
  });
  await proc.exited;
  expect(seen).toContain("done");
  expect(seen).toContain("ended 0");
}, 30_000);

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

test("the ssh connection dies during a run: the command goes on where it was, and nothing is missing", async () => {
  const r = await l.start(await repo(), "echo up; for i in 1 2 3 4 5 6 7 8; do sleep 0.2; echo $i; done; exit 3");
  await r.until("2\n");
  l.cut();
  const end = await r.end();
  expect(end).toMatchObject({ code: 3, stdout: "up\n1\n2\n3\n4\n5\n6\n7\n8\n" });
  expect(end.stderr).not.toContain("error");
});

/** A laptop whose machine can be made unreachable. */
async function unsteady(times: Record<string, number> = {}) {
  const ssh = await Bun.file(m.sshConfig).text();
  const u = await laptop({ config: "", times });
  await write(u.configDir, { ssh, "config.toml": byHand({ ...m, sshConfig: `${u.configDir}/ssh` }) });
  return {
    ...u,
    async away() {
      await write(u.configDir, { ssh: ssh.replace(/HostName \S+/, "HostName 127.0.0.1\n  Port 9") });
      u.cut();
    },
    back: () => write(u.configDir, { ssh }),
  };
}

test("a longer loss is said once, and so is the return", async () => {
  const u = await unsteady();
  const r = await u.start(await repo(), "echo up; sleep 3; echo done");
  await r.until("up");
  await u.away();
  await Bun.sleep(2500);
  await u.back();
  const { stdout, stderr, code } = await r.end();
  expect([code, stdout]).toEqual([0, "up\ndone\n"]);
  expect(stderr.match(/lost the connection to the machine/g)?.length).toBe(1);
  expect(stderr.match(/heatpipe: reconnected/g)?.length).toBe(1);
});

test("when it stays away for longer than the machine waits, the command ends with 125 and says why", async () => {
  const u = await unsteady({ lost: 1500 });
  const r = await u.start(await repo(), "echo up; sleep 5");
  await r.until("up");
  await u.away();
  const { stderr, code } = await r.end();
  expect(code).toBe(125);
  expect(stderr).toContain(
    "Your laptop was away for more than an hour, so the machine and the result are gone. Run the command again.",
  );
});

test("what a command printed can be read afterwards, and while it runs, by the laptop's own paths", async () => {
  const dir = await repo({ "a.txt": "a\n" });
  const r = await l.start(dir, "pwd; echo oh no >&2; sleep 2.5; echo done");
  await r.until("oh no", "err");
  const { id } = l
    .db()
    .openRuns()
    .find((x) => x.command.includes("oh no"))!;
  const kept = () => readOutput(id, { stateRoot: l.state });
  for (let i = 0; i < 40 && (await kept()) === null; i++) await Bun.sleep(50);
  expect((await kept())!.toSorted()).toEqual([dir, "oh no"].toSorted());
  expect((await r.end()).code).toBe(0);
  expect((await kept())!.at(-1)).toBe("done");
  // And where its project is.
  expect([...l.db().projectPlaces().values()].flat().map((p) => p.root)).toContain(dir);
  // Not when it isn't wanted, and then what was kept goes as well.
  const config = await Bun.file(path.join(l.configDir, "config.toml")).text();
  await write(l.configDir, { "config.toml": `keep_output = false\n${config}` });
  expect((await heatpipe(dir, ["run", "--", "echo", "private"])).stdout).toBe("private\n");
  expect(await readdir(path.join(l.state, "output"))).toEqual([]);
  await write(l.configDir, { "config.toml": config });
}, 30_000);
