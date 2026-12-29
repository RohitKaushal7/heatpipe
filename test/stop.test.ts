import { expect, test } from "bun:test";
import path from "node:path";
import { openDb } from "../src/laptop/db.ts";
import { identity } from "../src/laptop/process.ts";
import { tempDir } from "./fixtures.ts";

// `heatpipe stop`, with a record of its own and no daemon.

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");
async function laptop() {
  const state = await tempDir();
  const db = openDb(state);
  const stop = async (...args: string[]) => {
    const proc = Bun.spawn(["bun", CLI, "stop", ...args], {
      env: { ...process.env, HEATPIPE_STATE: state, HEATPIPE_CONFIG: state, HEATPIPE_SOCKETS: path.join(state, "s") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const err = await new Response(proc.stderr).text();
    return { code: await proc.exited, err };
  };
  const run = (id: string, pid: number, pidStart: string) =>
    db.startRun({ id, machine: "m", project: "app-0123abcd", command: "pnpm test", pid, pidStart, at: Date.now() });
  return { stop, run, db };
}

test("stop asks the command that waits for the run, and only that one", async () => {
  const [l, one, other] = [await laptop(), Bun.spawn(["sleep", "60"]), Bun.spawn(["sleep", "60"])];
  l.run("aaaaaa", one.pid, identity(one.pid)!);
  l.run("bbbbbb", other.pid, identity(other.pid)!);
  try {
    expect(await l.stop("aaaaaa")).toEqual({ code: 0, err: 'heatpipe: "pnpm test" has been asked to stop.\n' });
    await one.exited;
    expect([one.signalCode, other.exitCode]).toEqual(["SIGTERM", null]);
  } finally {
    one.kill();
    other.kill();
  }
}, 20_000);

test("what can't be stopped is said, and isn't a success", async () => {
  const [l, other] = [await laptop(), Bun.spawn(["sleep", "60"])];
  l.run("aaaaaa", other.pid, "1"); // (another program has its number by now)
  l.run("cccccc", other.pid, identity(other.pid)!);
  l.db.endRun("cccccc", { code: 0, at: Date.now() });
  try {
    const gone = await l.stop("aaaaaa");
    expect([gone.code, gone.err]).toEqual([125, expect.stringContaining("no longer exists")]);
    for (const id of ["cccccc", "zzzzzz"]) {
      const none = await l.stop(id);
      expect([none.code, none.err]).toEqual([125, expect.stringContaining(`There is no running command named ${id}`)]);
    }
    expect((await l.stop()).err).toContain("heatpipe stop RUN");
    expect(other.exitCode).toBeNull();
  } finally {
    other.kill();
  }
}, 20_000);
