import { expect, test } from "bun:test";
import path from "node:path";
import type { RunRow } from "../src/laptop/db.ts";
import { identity } from "../src/laptop/process.ts";
import { openFile, stopCommand } from "../src/status/source.ts";
import { standIns, tempDir } from "./fixtures.ts";

const runOf = (pid: number, pidStart: string): RunRow => ({
  ...{ id: "abc123", machine: "m", project: "app", command: "pnpm test", pid, pidStart, at: 1, endedAt: null },
  ...{ code: null, cpuMs: null, ram: null, rule: null, key: null, because: null, reason: null },
});

test("a run is stopped by asking the command that waits for it, as Ctrl-C there would", async () => {
  const proc = Bun.spawn(["sleep", "60"]);
  expect(stopCommand(runOf(proc.pid, identity(proc.pid)!))).toContain("is asked to stop");
  await proc.exited;
  expect(proc.signalCode).toBe("SIGTERM");
});

test("another program that has its number by now is left alone", async () => {
  const proc = Bun.spawn(["sleep", "60"]);
  try {
    expect(stopCommand(runOf(proc.pid, "1"))).toContain("isn't there any more");
    await Bun.sleep(100);
    expect(proc.exitCode).toBeNull();
  } finally {
    proc.kill();
  }
});

test("a file is opened with what the system has for it, and it is said if that comes to nothing", async () => {
  const dir = await tempDir();
  const [log, file] = [path.join(dir, "log"), path.join(dir, "a file.toml")];
  const name = process.platform === "darwin" ? "open" : "xdg-open";
  const before = process.env.PATH;
  try {
    process.env.PATH = `${await standIns({ [name]: `echo "$#:$1" > ${log}` })}:${before}`;
    expect(await openFile(file)).toBe("a file.toml is opened.");
    expect(await Bun.file(log).text()).toBe(`1:${file}\n`);
    process.env.PATH = `${await standIns({ [name]: "exit 3" })}:${before}`;
    expect(await openFile(file)).toBe(`Nothing here could open it: ${file}`);
    process.env.PATH = "/nowhere";
    expect(await openFile(file)).toBe(`Nothing here could open it: ${file}`);
  } finally {
    process.env.PATH = before;
  }
});
