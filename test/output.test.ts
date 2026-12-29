import { expect, test } from "bun:test";
import { chmodSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { keepOutput, LINES, readOutput, sweepOutput } from "../src/laptop/output.ts";
import { sh, tempDir } from "./fixtures.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const DAY = 24 * 3_600_000;

test("the last 200 lines, stdout and stderr in the order they came", async () => {
  const stateRoot = await tempDir();
  const kept = keepOutput("abc123", { stateRoot });
  for (let i = 1; i <= 1000; i++) kept.push(bytes(`${i % 2 ? "out" : "err"} ${i}\n`));
  await kept.end();
  const lines = (await readOutput("abc123", { stateRoot }))!;
  expect(LINES).toBe(200);
  expect(lines.length).toBe(200);
  expect([lines[0], lines.at(-1)]).toEqual(["out 801", "err 1000"]);
});

test("a last line without an end counts, and so does an empty one in between", async () => {
  const stateRoot = await tempDir();
  const kept = keepOutput("abc123", { stateRoot });
  kept.push(bytes("one\n\nthr"));
  kept.push(bytes("ee"));
  await kept.end();
  expect(await readOutput("abc123", { stateRoot })).toEqual(["one", "", "three"]);
});

test("nothing is too little to be kept: one letter, or a blank line at the beginning", async () => {
  const stateRoot = await tempDir();
  for (const [printed, lines] of [
    ["5", ["5"]],
    ["\n", [""]],
    ["\nhello\n", ["", "hello"]],
    ["\n\n", ["", ""]],
    ["ab", ["ab"]],
  ] as const) {
    const kept = keepOutput("abc123", { stateRoot });
    kept.push(bytes(printed));
    await kept.end();
    expect(await readOutput("abc123", { stateRoot })).toEqual([...lines]);
  }
});

test("a letter that is cut between two pieces stays whole", async () => {
  const stateRoot = await tempDir();
  const kept = keepOutput("abc123", { stateRoot });
  const all = bytes("grüße 🚀\n");
  for (const b of all) kept.push(Uint8Array.of(b));
  await kept.end();
  expect(await readOutput("abc123", { stateRoot })).toEqual(["grüße 🚀"]);
});

test("one line of 10 MB keeps its last 256 KB, from a whole letter on", async () => {
  const stateRoot = await tempDir();
  const kept = keepOutput("abc123", { stateRoot });
  const piece = bytes("ü".repeat(50_001));
  for (let i = 0; i < 100; i++) kept.push(piece);
  kept.push(bytes("!"));
  await kept.end();
  const [line, ...more] = (await readOutput("abc123", { stateRoot }))!;
  expect(more).toEqual([]);
  expect(bytes(line!).length).toBeGreaterThan(256 * 1024 - 4);
  expect(bytes(line!).length).toBeLessThanOrEqual(256 * 1024);
  expect(line).toMatch(/^ü+!$/);
  // The same in one piece.
  const other = keepOutput("def456", { stateRoot });
  other.push(bytes(`${"x".repeat(400_000)}\nend\n`));
  await other.end();
  const got = (await readOutput("def456", { stateRoot }))!;
  expect([got.length, got[1], got[0]!.length]).toEqual([2, "end", 256 * 1024 - 5]);
});

test("while the command runs it is there within about a second", async () => {
  const stateRoot = await tempDir();
  const kept = keepOutput("abc123", { stateRoot });
  expect(await readOutput("abc123", { stateRoot })).toBeNull();
  kept.push(bytes("first\n"));
  await Bun.sleep(1200);
  expect(await readOutput("abc123", { stateRoot })).toEqual(["first"]);
  kept.push(bytes("second\n"));
  expect(await readOutput("abc123", { stateRoot })).toEqual(["first"]);
  await kept.end();
  expect(await readOutput("abc123", { stateRoot })).toEqual(["first", "second"]);
});

test("a command that printed nothing is told from one whose output isn't there", async () => {
  const stateRoot = await tempDir();
  await keepOutput("abc123", { stateRoot }).end();
  expect(await readOutput("abc123", { stateRoot })).toEqual([]);
  expect(await readOutput("def456", { stateRoot })).toBeNull();
});

test("only this user can read it, whatever the umask", async () => {
  const stateRoot = await tempDir();
  const before = process.umask(0);
  try {
    const kept = keepOutput("abc123", { stateRoot });
    kept.push(bytes("secret\n"));
    await kept.end();
  } finally {
    process.umask(before);
  }
  expect(statSync(path.join(stateRoot, "output")).mode & 0o777).toBe(0o700);
  expect(statSync(path.join(stateRoot, "output/abc123")).mode & 0o777).toBe(0o600);
  expect(readdirSync(path.join(stateRoot, "output"))).toEqual(["abc123"]); // (nothing half written is left)
});

test("a folder that can't be written doesn't disturb the command", async () => {
  const stateRoot = await tempDir();
  chmodSync(stateRoot, 0o500);
  try {
    const kept = keepOutput("abc123", { stateRoot });
    for (let i = 0; i < 5; i++) kept.push(bytes("line\n"));
    await kept.end();
    expect(await readOutput("abc123", { stateRoot })).toBeNull();
  } finally {
    chmodSync(stateRoot, 0o700);
  }
});

test("after 7 days it is gone, and all of it at once when none is to be kept", async () => {
  const stateRoot = await tempDir();
  const now = Date.now();
  await sweepOutput({ stateRoot, now, keep: true }); // (there is no such folder yet)
  for (const id of ["old001", "new001"]) await keepOutput(id, { stateRoot }).end();
  const old = new Date(now - 7 * DAY - 1000);
  writeFileSync(path.join(stateRoot, "output/old002.part"), "left by a crash");
  for (const f of ["old001", "old002.part"]) utimesSync(path.join(stateRoot, "output", f), old, old);
  await sweepOutput({ stateRoot, now, keep: true });
  expect(readdirSync(path.join(stateRoot, "output"))).toEqual(["new001"]);
  await sweepOutput({ stateRoot, now, keep: false });
  expect(await readOutput("new001", { stateRoot })).toBeNull();
});

test("the check that runs every 15 minutes clears it away, also with no machine and a mistake in the configuration", async () => {
  const [stateRoot, configDir] = [await tempDir(), await tempDir({ "config.toml": "keep_output = maybe\n" })];
  for (const id of ["old001", "new001"]) await keepOutput(id, { stateRoot }).end();
  const old = new Date(Date.now() - 8 * DAY);
  utimesSync(path.join(stateRoot, "output/old001"), old, old);
  const cli = path.resolve(import.meta.dir, "../src/cli.ts");
  sh(stateRoot, "env", `HEATPIPE_STATE=${stateRoot}`, `HEATPIPE_CONFIG=${configDir}`, "bun", cli, "check");
  expect(readdirSync(path.join(stateRoot, "output"))).toEqual(["new001"]);
});
