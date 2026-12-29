import { expect, test } from "bun:test";
import type { RunRow } from "../src/laptop/db.ts";
import { identity } from "../src/laptop/process.ts";
import { stopCommand } from "../src/status/source.ts";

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
