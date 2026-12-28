import { expect, test } from "bun:test";
import { identity, processStart, whereIs } from "../src/laptop/process.ts";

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

test("one with a process number of another sandbox can't be judged from here", async () => {
  const p = Bun.spawn(["sleep", "5"]);
  const own = identity(p.pid)!;
  expect(whereIs(p.pid, own)).toBe("running");
  expect(whereIs(p.pid, own.replace(/^\d+/, "1"))).toBe("gone"); // (the number was used again)
  expect(whereIs(p.pid, own.replace(/@.*/, "@1"))).toBe("elsewhere");
  p.kill("SIGKILL");
  await p.exited;
  expect(whereIs(p.pid, own)).toBe("gone");
  // As seen from inside such a sandbox.
  const file = `${import.meta.dir}/../src/laptop/process.ts`;
  const code = `console.log(process.pid, (await import(${JSON.stringify(file)})).identity(process.pid))`;
  const apart = ["unshare", "--user", "--map-current-user", "--pid", "--fork", "--mount-proc"];
  const r = Bun.spawnSync([...apart, process.execPath, "-e", code]);
  const [pid, start] = r.stdout.toString().trim().split(" ");
  expect(whereIs(Number(pid), start!)).toBe("elsewhere");
});

test("one that has ended but wasn't collected yet counts as gone", async () => {
  const p = Bun.spawn(["sh", "-c", "sleep 0 & echo $!; exec sleep 2"], { stdout: "pipe" });
  const { value } = await p.stdout.getReader().read();
  const child = Number(Buffer.from(value!).toString());
  await Bun.sleep(200); // (its parent is now a sleep, which never asks for it)
  expect(processStart(child)).toBeNull();
  p.kill();
});
