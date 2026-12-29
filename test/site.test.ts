import { beforeAll, expect, test } from "bun:test";
import nodePath from "node:path";
import { ask } from "../site/src/routing/ask.ts";
import { basename, normalize } from "../site/src/routing/paths.ts";
import { SHOP } from "../site/src/routing/shop.ts";
import { resolveProject } from "../src/laptop/config.ts";
import { openDb } from "../src/laptop/db.ts";
import { matchRule } from "../src/laptop/heavy.ts";
import { detectProject } from "../src/laptop/detect.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

// What the website says about routing is what heatpipe does.

const CLI = nodePath.resolve(import.meta.dir, "../src/cli.ts");
const files = {
  "package.json": JSON.stringify(SHOP.package),
  "pnpm-lock.yaml": "lockfileVersion: 9\n",
  "tsconfig.json": "{}",
  "src/cart.test.ts": "",
};
let root: string;
let configDir: string;
beforeAll(async () => {
  // (heatpipe carries the machine's side with it, and doesn't start without)
  const top = nodePath.dirname(import.meta.dir);
  if (!(await Bun.file(`${top}/dist/runner.js`).exists())) sh(top, process.execPath, "run", "build:runner");
  root = await tempRepo(files);
  sh(root, "git", "remote", "add", "origin", "git@github.com:acme/shop.git");
  configDir = await tempDir({ "config.toml": '[accounts.a]\nhost = "h"\nowners = ["acme"]\n' });
  const list = (all: string[]) => JSON.stringify(all);
  await write(configDir, {
    "projects/shop.toml": `repo = "github.com/acme/shop"\n[route]\ncommands = ${list(SHOP.commands)}\nrenders = ${list(SHOP.renders)}\n`,
  });
});

test("the list on the page is the one that init proposes", async () => {
  const stateRoot = await tempDir();
  const here = async (tool: string) => ({ node: "26.13.1", pnpm: "11.1.2", ffmpeg: "8.0" })[tool] ?? null;
  const { toml } = await detectProject(root, { stateRoot, here });
  const { route } = Bun.TOML.parse(toml) as { route: { commands: string[]; renders: string[] } };
  expect(route).toEqual({ commands: SHOP.commands, renders: SHOP.renders });
});

/** What `heatpipe why` prints for a line typed in a shell. */
async function why(line: string, ms: number | null): Promise<string[]> {
  const state = await tempDir();
  const p = await resolveProject(root, configDir);
  const words = line.split(" ").filter((w) => !/^\w+=/.test(w));
  const at = words.indexOf("<");
  const argv = at < 0 ? words : words.slice(0, at);
  const route = { commands: SHOP.commands, renders: SHOP.renders };
  const match = matchRule(argv, route);
  if (ms !== null && match) {
    const db = openDb(state);
    const it = { project: p.key, command: line, rule: match.rule, key: match.key, because: "short" as const, reason: "" };
    db.ranHere({ ...it, at: 1_000_000, endedAt: 1_000_000 + ms, code: 0 });
  }
  const env: Record<string, string> = {
    ...{ PATH: process.env.PATH!, HOME: root, HEATPIPE_CONFIG: configDir, HEATPIPE_STATE: state },
    ...{ HEATPIPE_SOCKETS: `${state}/s`, HEATPIPE_WRANGLER: "/no", HEATPIPE_TEST_DIR: process.env.HEATPIPE_TEST_DIR! },
  };
  const known = Object.entries(env).map(([k, v]) => `${k}:${v.length}`);
  const typed = `${line.match(/^(\w+=\S* )*/)![0]}'${process.execPath}' '${CLI}' why -- ${line.replace(/^(\w+=\S* )*/, "")}`;
  const r = Bun.spawn(["sh", "-c", typed], {
    ...{ cwd: root, env: { ...env, HEATPIPE_KNOWN: known.join(" ") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  });
  const [out, err] = await Promise.all([new Response(r.stdout).text(), new Response(r.stderr).text()]);
  if (err) throw new Error(err);
  return out.trim().replaceAll(configDir, "~/.config/heatpipe").split("\n");
}

const LINES: [line: string, ms: number | null][] = [
  ["pnpm test", 90_000],
  ["pnpm test", 12_000],
  ["pnpm test", 2_000],
  ["pnpm test", null],
  ["pnpm run test", 90_000],
  ["pnpm --filter cart test", 90_000],
  ["mise exec -- pnpm test", 90_000],
  ["npx tsc --noEmit", 90_000],
  ["vitest run src/cart.test.ts", 12_000],
  ["pnpm test --watch", 90_000],
  ["pnpm test:watch", 90_000],
  ["pnpm test --help", 90_000],
  ["pnpm install", 90_000],
  ["pnpm build", 90_000],
  ["git status", 90_000],
  ["API_URL=http://localhost pnpm test", 90_000],
  ["API_URL=1 DEBUG=1 pnpm test", 90_000],
  ["CI=1 pnpm test", 90_000],
  ["NO_COLOR=1 TZ=UTC pnpm test", 12_000],
  ["HEATPIPE=off pnpm test", 90_000],
  ["pnpm test < package.json", 90_000],
  ["pnpm test /etc/hosts", 90_000],
  ["node server.js", 90_000],
];
for (const [line, ms] of LINES)
  test.concurrent(`the page says of "${line}", ${ms ?? "never run"}, what heatpipe why says`, async () => {
    expect(ask(line, { ms, up: false, isTerminal: false }).why).toEqual(await why(line, ms));
  });

test("with a machine up it goes there, but for what is quick", async () => {
  const code = await Bun.file(nodePath.resolve(import.meta.dir, "../src/commands/route.ts")).text();
  const up = ask("pnpm test", { ms: 90_000, up: true });
  expect(up).toMatchObject({ there: true, why: ["on the machine: one is up", expect.stringContaining("rule: pnpm test")] });
  expect(code).toContain(`tell("${up.why[0]}")`);
  expect(ask("pnpm test", { ms: 2_000, up: true })).toMatchObject({ there: false });
});

test("whatever is typed gets an answer", () => {
  for (const line of ["", "   ", "=", "'", '"pnpm test', "pnpm", "--", "A=1", "< x", "pnpm test && rm x", "é ü 🙂", "x".repeat(5000), "$(x)", "\\"])
    for (const up of [true, false]) {
      const a = ask(line, { ms: null, up });
      expect(a.rows.length).toBeGreaterThan(0);
      expect(a.verdict).not.toBe("");
    }
});

test("paths come out as Node has them", () => {
  for (const p of ["a/b/../c", "./x", "/a//b/", "node_modules/.bin/../typescript/bin/tsc", "..", "../../a", "", ".", "/", "a/", "/../a"]) {
    expect([p, normalize(p)]).toEqual([p, nodePath.posix.normalize(p)]);
    expect([p, basename(p)]).toEqual([p, nodePath.posix.basename(p)]);
  }
});
