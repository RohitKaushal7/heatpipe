import { expect, test } from "bun:test";
import { whatNow } from "../src/machine/away.ts";

const MIN = 60_000;
const nothing = { running: false, held: false, idleFor: 0 };
const laptop = { silentFor: 5 * MIN, idle: 10 * MIN, lost: 60 * MIN, watcher: true };

test("while the laptop is heard, everything is the laptop's to decide", () => {
  for (const u of [nothing, { ...nothing, idleFor: 9999 * MIN }, { running: true, held: true, idleFor: 0 }])
    for (const watcher of [true, false]) expect(whatNow(u, { ...laptop, silentFor: 29_999, watcher })).toBe("stay");
});

test("with nothing going on it goes 10 minutes after its last use", () => {
  for (const watcher of [true, false]) {
    expect(whatNow({ ...nothing, idleFor: 9.99 * MIN }, { ...laptop, watcher })).toBe("stay");
    expect(whatNow({ ...nothing, idleFor: 10 * MIN }, { ...laptop, watcher })).toBe("off");
  }
  expect(whatNow({ ...nothing, idleFor: 10 * MIN }, { ...laptop, silentFor: 30_000 })).toBe("off");
});

test("a run or a result keeps it for an hour from when the laptop left, however long it has been idle", () => {
  for (const u of [
    { running: true, held: false, idleFor: 0 },
    { running: false, held: true, idleFor: 0 },
    { running: true, held: true, idleFor: 0 },
  ]) {
    expect(whatNow(u, { ...laptop, silentFor: 59.99 * MIN })).toBe("stay");
    expect(whatNow(u, { ...laptop, silentFor: 60 * MIN })).toBe("off");
  }
});

test("without a watcher, switching off saves nothing: runs are stopped, and results wait for the laptop", () => {
  const o = { ...laptop, silentFor: 60 * MIN, watcher: false };
  expect(whatNow({ running: true, held: false, idleFor: 0 }, o)).toBe("stop runs");
  expect(whatNow({ running: true, held: true, idleFor: 0 }, o)).toBe("stop runs");
  expect(whatNow({ running: false, held: true, idleFor: 0 }, o)).toBe("stay");
  expect(whatNow({ running: true, held: false, idleFor: 0 }, { ...o, silentFor: 59.99 * MIN })).toBe("stay");
});
