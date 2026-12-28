import { expect, test } from "bun:test";
import { processStart } from "../src/laptop/process.ts";

test("a process is known by its number and its start, and is gone when it has ended", async () => {
  const own = processStart(process.pid);
  expect(own).toMatch(/^\d+$/);
  expect(processStart(process.pid)).toBe(own);
  const p = Bun.spawn(["sleep", "5"]);
  const start = processStart(p.pid);
  expect(start).not.toBeNull();
  p.kill("SIGKILL");
  await p.exited;
  expect(processStart(p.pid)).toBeNull();
});

test("one that has ended but wasn't collected yet counts as gone", async () => {
  const p = Bun.spawn(["sh", "-c", "sleep 0 & echo $!; exec sleep 2"], { stdout: "pipe" });
  const { value } = await p.stdout.getReader().read();
  const child = Number(Buffer.from(value!).toString());
  await Bun.sleep(200); // (its parent is now a sleep, which never asks for it)
  expect(processStart(child)).toBeNull();
  p.kill();
});
