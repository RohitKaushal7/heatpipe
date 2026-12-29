import { expect, test } from "bun:test";
import type { RouteConfig } from "../src/laptop/config.ts";
import { decide, type Facts, PATIENCE } from "../src/laptop/decide.ts";

const route = (o: Partial<RouteConfig> = {}): RouteConfig => ({
  ...{
    commands: ["pnpm test"],
    renders: [],
    needs: [],
    brings: [],
    hereUnder: 20_000,
    alwaysHereUnder: 5000,
    maxSend: 10e6,
  },
  ...o,
});
const nothing = { inside: [], folders: [], outs: [], refused: null };
const facts = (o: Partial<Facts> = {}): Facts => ({
  ...{ input: "none", variables: [], named: nothing, ffmpeg: null, isRender: false, guess: null, steady: null },
  ...o,
});
const last = (seconds: number) => ({ ms: seconds * 1000, of: "same" as const });

test("a command goes there, and how long it waits for a machine depends on how long it took last time", () => {
  expect(PATIENCE).toBe(75_000);
  expect(decide(facts(), route())).toEqual({ where: "there", patience: PATIENCE, why: "it has never run before" });
  expect(decide(facts({ guess: last(6) }), route())).toEqual({
    ...{ where: "there", patience: 0, why: "it took 6 s last time" },
  });
  expect(decide(facts({ guess: last(20) }), route())).toMatchObject({ patience: PATIENCE });
  expect(decide(facts({ guess: last(19.9) }), route())).toMatchObject({ patience: 0 });
  expect(decide(facts({ guess: { ms: 90_000, of: "kind" } }), route())).toEqual({
    ...{ where: "there", patience: PATIENCE, why: "similar commands take about 90 s" },
  });
});

test("that is one setting: 0 always waits, and a large one never does", () => {
  expect(decide(facts({ guess: last(0.1) }), route({ hereUnder: 0 }))).toMatchObject({ patience: PATIENCE });
  expect(decide(facts({ guess: last(3600) }), route({ hereUnder: 1e9 }))).toMatchObject({ patience: 0 });
  expect(decide(facts(), route({ hereUnder: 1e9 }))).toMatchObject({ patience: 0 });
});

test("a command that is known to be quick stays here also with a machine up, unless that is switched off", () => {
  const quick = facts({ guess: last(3), steady: 3100 });
  expect(decide(quick, route())).toEqual({
    ...{ where: "here", because: "quick" },
    why: "it only takes 3.1 s, and commands under 5 s run locally",
  });
  expect(decide(facts({ steady: 5000 }), route())).toMatchObject({ where: "there" });
  expect(decide(quick, route({ alwaysHereUnder: 0 }))).toMatchObject({ where: "there", patience: 0 });
  expect(decide(quick, route({ alwaysHereUnder: 2500 }))).toMatchObject({ where: "there" });
  // One that was quick last time isn't known to be: it may have failed at its start.
  expect(decide(facts({ guess: last(1) }), route())).toMatchObject({ where: "there" });
});

test("a film that nobody has timed doesn't wait for a machine: most that are made by hand are short", () => {
  expect(decide(facts({ isRender: true }), route())).toMatchObject({ where: "there", patience: 0 });
  expect(decide(facts({ isRender: true, guess: { ms: 90_000, of: "kind" } }), route())).toMatchObject({
    patience: PATIENCE,
  });
});

test("it runs here when the machine couldn't have what it needs, and says what that is", () => {
  const here = (o: Partial<Facts>) => decide(facts(o), route());
  expect(here({ variables: ["SLOW_TESTS"] })).toEqual({
    ...{ where: "here", because: "variable" },
    why: "SLOW_TESTS is set, but isn't listed under env in the project's configuration",
  });
  expect(here({ variables: ["A", "B"] })).toMatchObject({
    why: "A and B are set, but aren't listed under env in the project's configuration",
  });
  expect(here({ variables: null })).toMatchObject({ where: "here", because: "variable" });
  expect(here({ input: "given" })).toEqual({
    where: "here",
    because: "input",
    why: "its input comes from a file or a pipe",
  });
  const refused = "~/x.mp4 lies outside the project";
  expect(here({ named: { ...nothing, refused } })).toEqual({ where: "here", because: "file", why: refused });
  expect(here({ ffmpeg: "the machine's ffmpeg is 6.1" })).toMatchObject({ where: "here", because: "ffmpeg" });
  expect(here({ named: { ...nothing, font: "it names a font" } })).toEqual({
    ...{ where: "here", because: "font", why: "it names a font" },
  });
});
