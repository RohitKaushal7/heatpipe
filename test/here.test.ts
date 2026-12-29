import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { openDb } from "../src/laptop/db.ts";
import { refresh } from "../src/laptop/stand-ins.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

// A heavy command that runs on the laptop after all, through heatpipe itself: it has to be as if there were no heatpipe. `pnpm test`
// is a script here, and names a file that can't go along.

const PNPM = `#!/bin/bash
shift
case $1 in
  sleep) echo started; sleep 5 ;;
  fd) echo to-five >&5 ;;
  exit) exit $2 ;;
  open) echo "\${HEATPIPE_OPEN-none}" ;;
  *) cat "$@" ;;
esac
`;
let run: (script: string, o?: { state?: string }) => { out: string; err: string; code: number | null };
let state: string;
let config: string;
const CLI = path.resolve(import.meta.dir, "../src/cli.ts");
let start: (script: string) => Bun.Subprocess<"ignore", "pipe", "pipe">;
beforeAll(async () => {
  const [share, real] = [await tempDir(), await tempDir()];
  [state, config] = [await tempDir(), await tempDir()];
  const dir = await tempRepo({ "a.txt": "a\n" });
  sh(dir, "git", "remote", "add", "origin", "https://github.com/acme/app.git");
  await writeFile(path.join(real, "pnpm"), PNPM, { mode: 0o755 });
  await write(config, {
    "config.toml": '[accounts.a]\nhost = "nowhere.invalid"\nowners = ["acme"]\n',
    "projects/app.toml": 'repo = "github.com/acme/app"\n[route]\ncommands = ["pnpm test"]\n',
  });
  const env = {
    ...{ HOME: process.env.HOME!, PATH: `${real}:/usr/bin:/bin`, LANG: "C.UTF-8" },
    ...{ HEATPIPE_CONFIG: config, HEATPIPE_STATE: state, HEATPIPE_SHARE: share },
  };
  const program = [process.execPath, CLI];
  await refresh({ configDir: config, share, state, program, path: env.PATH }, { force: true });
  const cmd = (script: string) => ["bash", "-c", `. '${share}/hook.sh'\n${script}`];
  start = (script) =>
    Bun.spawn(cmd(script), { cwd: dir, env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  run = (script, o = {}) => {
    const all = { ...env, ...(o.state ? { HEATPIPE_STATE: o.state } : {}) };
    const r = Bun.spawnSync(cmd(script), { cwd: dir, env: all, stdin: "ignore" });
    return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
  };
});

test("it has its own exit code, and gets what the shell made for it: <(…) and open files", () => {
  expect(run("X=1 pnpm test exit 3")).toMatchObject({
    code: 3,
    err: expect.stringContaining("X is set, but isn't listed"),
  });
  expect(run("pnpm test <(echo one) <(echo two)")).toMatchObject({ out: "one\ntwo\n" });
  expect(run("exec 5>&1; X=1 pnpm test fd").out).toBe("to-five\n");
  expect(run("X=1 pnpm test open").out).toBe("none\n"); // (that was between the stand-in and heatpipe)
});

test("whatever goes wrong with heatpipe's own notes is none of its concern", async () => {
  const other = await tempDir();
  openDb(other);
  const db = new Database(path.join(other, "heatpipe.db"));
  for (const table of ["runs", "said"])
    db.run(`create trigger no_${table} before insert on ${table} begin select raise(abort, 'the disk is full'); end`);
  db.close();
  const r = run("X=1 pnpm test exit 4", { state: other });
  expect(r).toEqual({ out: "", err: expect.stringMatching(/^heatpipe: X is set, but isn't listed[^\n]*\n$/), code: 4 });
});

test("any heatpipe command has the stand-ins look for new rules", async () => {
  expect(run("LINT=1 pnpm lint a.txt").err).toBe("");
  await write(config, {
    "projects/app.toml": 'repo = "github.com/acme/app"\n[route]\ncommands = ["pnpm test", "pnpm lint"]\n',
  });
  run(`'${process.execPath}' '${CLI}' --help`);
  expect(run("LINT=1 pnpm lint a.txt").err).toContain("LINT is set, but isn't listed");
});

test("a Ctrl-C ends the loop it is in, as without heatpipe", async () => {
  const p = start("for i in 1 2 3; do X=1 pnpm test sleep; echo after; done");
  const reader = p.stdout.getReader();
  let out = "";
  while (!out.includes("started")) out += Buffer.from((await reader.read()).value!).toString();
  process.kill(-p.pid, "SIGINT");
  for (let r = await reader.read(); !r.done; r = await reader.read()) out += Buffer.from(r.value!).toString();
  await p.exited;
  expect([out, p.signalCode]).toEqual(["started\n", "SIGINT"]);
  expect(openDb(state).lastRuns(1)[0]).toMatchObject({ machine: "here", code: 130 });
});
