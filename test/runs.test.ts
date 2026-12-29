import { expect, test } from "bun:test";
import { type Place, Runs } from "../src/machine/runs.ts";
import type { RunRequest } from "../src/shared/protocol.ts";
import { tempDir } from "./fixtures.ts";

test("a run is known from the moment it arrives: a command that connects again at once must find it", async () => {
  const runs = new Runs(await tempDir());
  // (what it needs to really run isn't here; that it is known doesn't depend on it)
  const place = { project: { key: "k", name: "n", dir: "/nowhere" }, store: null, base: null } as unknown as Place;
  const request = { folder: {}, withs: [], maxMs: 1000 } as unknown as RunRequest;
  const starting = runs.start("abcdef", place, request, new Uint8Array());
  expect(runs.get("abcdef")).not.toBeNull();
  expect(runs.inUse).toBe(true);
  await starting;
  expect(() => runs.start("abcdef", place, request, new Uint8Array())).toThrow("already");
  expect(() => runs.start("../evil", place, request, new Uint8Array())).toThrow("name");
  await runs.drop("abcdef"); // (which closes its files)
});

test("only who closed a machine opens it again", async () => {
  const runs = new Runs(await tempDir());
  runs.close("itself");
  runs.close("daemon");
  runs.reopen("itself");
  expect(runs.closing).toBe(true);
  runs.reopen("daemon");
  expect(runs.closing).toBe(false);
});
