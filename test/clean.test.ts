import { expect, test } from "bun:test";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { dropProject, findUnused, markUsed, sweepGone } from "../src/machine/clean.ts";
import { tempDir } from "./fixtures.ts";

const DAY = 24 * 3_600_000;
const NOW = Date.parse("2027-01-31T12:00:00Z");

async function dropUnused(root: string, now: number): Promise<string[]> {
  const old = await findUnused(root, now);
  for (const key of old) await dropProject(root, key);
  return old;
}
/** A project's folder that was last used so many days before now. Null: from before that was noted, made that long ago. */
async function project(root: string, key: string, days: number, o: { noted?: boolean } = {}) {
  const dir = path.join(root, key);
  await mkdir(path.join(dir, "bases"), { recursive: true });
  await writeFile(path.join(dir, "bases", "a.sqfs"), "x");
  const at = new Date(NOW - days * DAY);
  if (o.noted !== false) await markUsed(dir, at.getTime());
  await utimes(dir, at, at);
}

test("a project that nothing has used for 30 days goes, and no other", async () => {
  const root = await tempDir();
  await project(root, "old-1", 31);
  await project(root, "new-1", 29);
  await project(root, "today", 0);
  await project(root, "old-unnoted", 45, { noted: false });
  await project(root, "new-unnoted", 3, { noted: false });
  expect((await dropUnused(root, NOW)).sort()).toEqual(["old-1", "old-unnoted"]);
  expect((await readdir(root)).sort()).toEqual(["new-1", "new-unnoted", "today"]);
});

test("a clock that was wrong removes nothing: a last use in the future counts as now", async () => {
  const root = await tempDir();
  await project(root, "ahead", -400);
  expect(await dropUnused(root, NOW)).toEqual([]);
});

test("what isn't a project's folder is left alone", async () => {
  const root = await tempDir({ "a file": "x" });
  await mkdir(path.join(root, ".hidden"));
  await utimes(path.join(root, ".hidden"), new Date(0), new Date(0));
  await utimes(path.join(root, "a file"), new Date(0), new Date(0));
  expect(await dropUnused(root, NOW)).toEqual([]);
  expect((await readdir(root)).sort()).toEqual([".hidden", "a file"]);
  expect(await dropUnused(path.join(root, "nowhere"), NOW)).toEqual([]);
});

test("one that was only half removed is no project any more, and goes at the next look", async () => {
  const root = await tempDir();
  await project(root, "old-1", 31);
  // As it is left when the removing is interrupted: under its other name.
  await mkdir(path.join(root, ".gone-old-2-12345678", "store.git"), { recursive: true });
  expect(await findUnused(root, NOW)).toEqual(["old-1"]);
  await sweepGone(root);
  expect(await readdir(root)).toEqual(["old-1"]);
});
