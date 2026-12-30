import { expect, test } from "bun:test";
import { anyKey, matchRule, plainForm, wordsOf } from "../src/laptop/heavy.ts";

const RULES = {
  commands: ["pnpm test", "pnpm typecheck", "node scripts/test.mjs", "node --test", "tsc", "vitest", "cargo test"],
  renders: ["ffmpeg", "node *film*.ts", "hyperframes render"],
};
const words = (line: string) => line.split(" ");
const rule = (line: string) => matchRule(words(line), RULES)?.rule ?? null;

for (const [line, want] of [
  ["pnpm test", "pnpm test"],
  ["pnpm test packages/core/x.test.ts --concurrency 4", "pnpm test"],
  ["pnpm run test", "pnpm test"],
  ["pnpm --filter @a/b --filter c test", "pnpm test"],
  ["pnpm -r typecheck", "pnpm typecheck"],
  ["pnpm --silent -F @a/b typecheck", "pnpm typecheck"],
  ["pnpm -C packages/core exec tsc --noEmit", "tsc"],
  ["pnpm --filter=@a/b exec tsc -p .", "tsc"],
  ["pnpm dlx vitest run", "vitest"],
  ["mise exec -- pnpm test", "pnpm test"],
  ["mise x -- pnpm exec tsc", "tsc"],
  ["mise -q exec -y -- node --test a.ts", "node --test"],
  ["npx tsc -p .", "tsc"],
  ["npx --yes tsc", "tsc"],
  ["bunx vitest run", "vitest"],
  ["tsc", "tsc"],
  ["node ./node_modules/.bin/../typescript/bin/tsc --noEmit", "tsc"],
  ["/abs/project/node_modules/.bin/vitest run", "vitest"],
  ["/usr/bin/node --test a.ts", "node --test"],
  ["node --import tsx --import ./x.ts --test a.ts", "node --test"],
  ["node scripts/test.mjs --quick", "node scripts/test.mjs"],
  ["node ./scripts/test.mjs", "node scripts/test.mjs"],
  ["node --import tsx /tmp/work/film2.ts", "node *film*.ts"],
  ["ffmpeg -v error -i a.mp4 b.mp4", "ffmpeg"],
  ["hyperframes render --out x", "hyperframes render"],
  ["ffmpeg -framerate 30 -i out/%04d.jpg -c:v libx264 b.mp4", "ffmpeg"],
  ["ffmpeg -i a.mp4 out/%04d.png", "ffmpeg"],
  ["ffmpeg -i a.mp4 -c:v libx264 -c:a copy b.mp4", "ffmpeg"],
  ["ffmpeg -i a.mp4 -frames:v 300 b.mp4", "ffmpeg"],
  ["ffmpeg -i a.mp4 -af loudnorm=print_format=json -f null -", "ffmpeg"],
  ["ffmpeg -i a.mp4 b.gif", "ffmpeg"],
  ["ffmpeg -loop 1 -i a.png -t 5 b.mp4", "ffmpeg"],
  ["cargo +nightly test --release", "cargo test"],
  ["tsc -b", "tsc"],
  ["tsc -p web", "tsc"],
  ["vitest run -t w", "vitest"],
] as const)
  test(`${line}  is  ${want}`, () => expect(rule(line)).toBe(want));

for (const line of [
  "mise x node@22 -- pnpm test", // (with other versions than the project's)
  "mise exec -C other -- pnpm test",
  "mise run test",
  "pnpm test --watch",
  "pnpm test:unit",
  "pnpm testing",
  "pnpm add vitest",
  "pnpm why tsc",
  "pnpm --help test",
  "pnpm",
  "tsc -w",
  "tsc --version",
  "tsc --watch -p .",
  "tsc --watch=true",
  "tsc -bw",
  "tsc -b -w",
  "pnpm test -w",
  "pnpm test --watch=all",
  "pnpm test -- --watch",
  "vitest --ui",
  "vitest --watch=true",
  "vitest bench -w",
  "vitest --help",
  "vitest watch",
  "vitest dev",
  "node test.js",
  "node -e require('./scripts/test.mjs')",
  "node -v",
  "node other.js scripts/test.mjs", // (a file that is given to another program)
  "git commit -m tsc",
  "echo pnpm test",
  "ffmpeg -version",
  "ffmpeg -hwaccel vaapi -i a.mp4 b.mp4",
  "ffmpeg -i a.mp4 -c:v h264_nvenc b.mp4",
  "ffmpeg -vaapi_device /dev/dri/renderD128 -i a.mp4 b.mp4",
  "ffmpeg -i - b.mp4",
  "ffmpeg -f rawvideo -i pipe:0 b.mp4",
  // Agents mostly take pictures out of films and put them together. That is quicker here than sending anything.
  "ffmpeg -y -ss 3 -i a.mp4 -frames:v 1 b.png",
  "ffmpeg -i a.mp4 -vframes 1 -update 1 b.jpg",
  "ffmpeg -i a.png -i b.png -filter_complex hstack c.jpg",
  "ffmpeg -pattern_type glob -i *.jpg -vf tile=10x3 -frames:v 1 sheet.jpg",
  "ffmpeg -i a.png -i b.png -lavfi psnr -f null -",
  "ffmpeg -i a.mp4 -c copy b.mkv",
  "ffmpeg -f concat -i l.txt -codec copy b.mp4",
  "ffmpeg -i a.mp4 -c:v copy -an b.mp4",
  "ffmpeg -i a.mp4 -vn b.wav",
  "ffmpeg -i a.mp4 b.mp3",
  "node scripts/filmless.js",
  "cargo build",
])
  test(`${line}  is nothing heavy`, () => expect(rule(line)).toBeNull());

test("ffmpeg and renders are told from the rest", () => {
  expect(matchRule(["ffmpeg", "-i", "a", "b"], RULES)?.isRender).toBe(true);
  expect(matchRule(["tsc"], RULES)?.isRender).toBe(false);
});

test("the same command has the same key however it is typed, and another one another", () => {
  const key = (line: string) => matchRule(words(line), RULES)!.key;
  const one = key("pnpm test a.test.ts");
  for (const same of [
    "pnpm run test a.test.ts",
    "mise exec -- pnpm test a.test.ts",
    "mise x -- pnpm run test a.test.ts",
  ])
    expect(key(same)).toBe(one);
  for (const other of ["pnpm test b.test.ts", "pnpm test", "pnpm --filter x test a.test.ts"])
    expect(key(other)).not.toBe(one);
  expect(matchRule(["tsc", "a b"], RULES)!.key).not.toBe(matchRule(["tsc", "a", "b"], RULES)!.key);
});

test("bun's own words are something else than scripts of the same name", () => {
  const is = (rule: string, line: string) => matchRule(words(line), { commands: [rule], renders: [] }) !== null;
  expect([is("bun test", "bun test a"), is("bun run test", "bun run test a")]).toEqual([true, true]);
  expect([is("bun test", "bun run test"), is("bun run test", "bun test")]).toEqual([false, false]);
  expect([is("bun run test", "bun --silent run test"), is("bun run test", "bun run --silent test")]).toEqual([
    true,
    true,
  ]);
  expect([is("bun lint", "bun run lint"), is("bun run lint", "bun lint")]).toEqual([true, true]); // (these are the same)
  expect(wordsOf(["bun run test"])).toEqual(["test"]);
});

test("a script that goes on for ever, or waits for keys in a terminal, stays here", () => {
  const go = (line: string, script: string, isTerminal = false) =>
    matchRule(words(line), RULES, { isTerminal, script: (name) => (name === "test" ? script : null) })?.rule ?? null;
  expect([go("pnpm test", "vitest"), go("pnpm test", "vitest", true)]).toEqual(["pnpm test", null]);
  expect([go("pnpm test", "vitest run", true), go("pnpm test run", "vitest", true)]).toEqual([
    "pnpm test",
    "pnpm test",
  ]);
  for (const forEver of ["jest --watch", "NODE_ENV=test jest --watchAll", "vitest watch", "tsc -w"])
    expect([forEver, go("pnpm run test", forEver)]).toEqual([forEver, null]);
  expect(go("pnpm test", "tsc && vitest", true)).toBeNull();
  for (const wrapped of [
    "dotenv -e .env -- vitest",
    "env -u CI vitest",
    "(cd a && vitest)",
    "tsx watch a.ts",
    "nodemon a.js",
  ])
    expect([wrapped, go("pnpm test", wrapped, true)]).toEqual([wrapped, null]);
  expect(go("pnpm typecheck", "vitest watch")).toBe("pnpm typecheck");
});

test("a rule can be written with spaces in it, and one that is empty matches nothing", () => {
  expect(matchRule(["node", "my film.ts"], { commands: [], renders: ["node *film*.ts"] })?.rule).toBe("node *film*.ts");
  expect(matchRule(["node", "x"], { commands: ["", "  "], renders: [] })).toBeNull();
  expect(matchRule([], RULES)).toBeNull();
});

test("the words a stand-in looks for: one of each rule is in every command that it matches", () => {
  const found = wordsOf([...RULES.commands, ...RULES.renders]);
  expect(found).toEqual([
    "test",
    "typecheck",
    "scripts/test.mjs",
    "--test",
    "tsc",
    "vitest",
    "ffmpeg",
    "film",
    "render",
  ]);
  // (what is within another one's word is left out by whoever writes the pattern)
});

test("the plain form leaves alone what it doesn't know", () => {
  expect(plainForm(["pnpm", "--filter", "x", "exec", "tsc", "--noEmit"])).toEqual(["tsc", "--noEmit"]);
  expect(plainForm(["mise", "exec", "--", "make", "all"])).toEqual(["make", "all"]);
  expect(plainForm(["pnpm", "install"])).toEqual(["pnpm", "install"]);
  expect(plainForm(["node", "a.js", "exec", "tsc"])).toEqual(["node", "a.js", "exec", "tsc"]);
});

test("where it was typed counts, and so does a terminal for a program that would wait for keys", () => {
  const at = (cwd: string) => matchRule(["tsc"], RULES, { cwd })!.key;
  expect(at("packages/a")).not.toBe(at("packages/b"));
  expect(matchRule(["vitest"], RULES, { isTerminal: true })).toBeNull();
  expect(matchRule(["vitest", "run"], RULES, { isTerminal: true })?.rule).toBe("vitest");
  expect(matchRule(["vitest"], RULES)?.rule).toBe("vitest");
});

test("every command has a key: a routed one its own, and one on fewer CPUs another", () => {
  const argv = words("mise exec -- pnpm test packages/core");
  expect(anyKey(argv, "")).toBe(matchRule(argv, RULES)!.key);
  expect(anyKey(argv, "packages")).toBe(matchRule(argv, RULES, { cwd: "packages" })!.key);
  expect(anyKey(words("python3 render.py"), "")).toMatch(/^[0-9a-f]{16}$/);
  expect(anyKey(words("python3 render.py"), "")).not.toBe(anyKey(words("python3 other.py"), ""));
  expect(new Set([anyKey(argv, ""), anyKey(argv, "", 4), anyKey(argv, "", 8)]).size).toBe(3);
});
