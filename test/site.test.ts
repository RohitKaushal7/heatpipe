import { beforeAll, expect, test } from "bun:test";
import { exists } from "node:fs/promises";
import nodePath from "node:path";
import { MINUTES, simulate } from "../site/src/agents/model.ts";
import { MOST, pictureOf } from "../site/src/agents/picture.ts";
import { type Box, sceneOf, type Taken } from "../site/src/camera/scene.ts";
import { REPO } from "../site/src/data/project.ts";
import { linkFrom } from "../site/src/docs/links.ts";
import { ask } from "../site/src/routing/ask.ts";
import { standIns } from "../site/src/routing/browser.ts";
import { basename, normalize } from "../site/src/routing/paths.ts";
import { SHOP } from "../site/src/routing/shop.ts";
import { resolveProject } from "../src/laptop/config.ts";
import { openDb } from "../src/laptop/db.ts";
import { detectProject } from "../src/laptop/detect.ts";
import { matchRule } from "../src/laptop/heavy.ts";
import { identity } from "../src/laptop/process.ts";
import type { MachineEntry } from "../src/laptop/rules.ts";
import { NEVER_SENT } from "../src/shared/secrets.ts";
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
  configDir = await tempDir({
    "config.toml": '[accounts.a]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n',
  });
  await write(root, { ".env.local": "A=1\n" }); // (new, so never sent)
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
  expect(route).toMatchObject({ commands: SHOP.commands, renders: SHOP.renders });
});

const MACHINE: MachineEntry = {
  ...{
    name: "heatpipe-aaaaaa",
    account: "a",
    tag: "heatpipe-of-tests",
    id: "1",
    address: "192.0.2.1",
    hostKey: "k",
    size: "c-16",
  },
  ...{
    price: 0.5,
    region: "blr1",
    madeAt: 1,
    state: "up",
    heard: null,
    savingAt: null,
    image: null,
    matchedAt: 1,
    refused: null,
  },
};
/** What `heatpipe why` prints for a line typed in a shell. */
async function why(line: string, ms: number | null, up: boolean): Promise<string[]> {
  const state = await tempDir();
  if (up) {
    // A machine in heatpipe's record, and a daemon that is running: this process.
    const db = openDb(state);
    db.becomeDaemon({ pid: process.pid, start: identity(process.pid)! }, () => false);
    db.addMachine(MACHINE);
  }
  const p = await resolveProject(root, configDir);
  const words = line.split(" ").filter((w) => !/^\w+=/.test(w));
  const at = words.indexOf("<");
  const argv = at < 0 ? words : words.slice(0, at);
  const route = { commands: SHOP.commands, renders: SHOP.renders };
  const match = matchRule(argv, route);
  if (ms !== null && match) {
    const db = openDb(state);
    const it = {
      project: p.key,
      command: line,
      rule: match.rule,
      key: match.key,
      because: "short" as const,
      reason: "",
    };
    db.ranHere({ ...it, at: 1_000_000, endedAt: 1_000_000 + ms, code: 0 });
  }
  const env: Record<string, string> = {
    ...{ PATH: process.env.PATH!, HOME: root, HEATPIPE_CONFIG: configDir, HEATPIPE_STATE: state },
    ...{ HEATPIPE_SOCKETS: `${state}/s`, HEATPIPE_WRANGLER: "/no", HEATPIPE_TEST_DIR: process.env.HEATPIPE_TEST_DIR! },
  };
  const known = Object.entries(env).map(([k, v]) => `${k}:${v.length}`);
  // (the program that is installed doesn't read the folder's .env files either: scripts/build.sh)
  const typed = `${line.match(/^(\w+=\S* )*/)![0]}'${process.execPath}' --no-env-file '${CLI}' why -- ${line.replace(/^(\w+=\S* )*/, "")}`;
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
  ["pnpm test .env.local", 90_000],
  ["pnpm test --env-file=.env.local", 90_000],
  ["pnpm test --config=/etc/hosts", 90_000],
  ["pnpm test --out=/tmp/report-that-is-not-there.xml", 90_000],
  ["CLAUDECODE=1 pnpm test", 90_000],
  ["PAGER=cat pnpm test", 90_000],
  ["PATHS=1 pnpm test", 90_000],
];
for (const [line, ms] of LINES)
  for (const up of [false, true])
    test.concurrent(`the page says of "${line}", ${ms ?? "never run"}, ${up ? "a" : "no"} machine up, what heatpipe why says`, async () => {
      const a = ask(line, { ms, up, isTerminal: false });
      const says = await why(line, ms, up);
      expect(a.why).toEqual(says);
      expect(a.there).toBe(says[0]!.startsWith("on the machine"));
    });

test("what only starts another command is looked through, as a shell would find the other by its name", () => {
  const says = (line: string) => ask(line, { ms: 90_000, up: true });
  for (const line of [
    "timeout 120 pnpm test",
    "timeout -k 5 -s INT 2m pnpm test",
    "time pnpm test",
    "env CI=1 pnpm test",
    "nice -n 5 pnpm test",
  ])
    expect([line, says(line).there, says(line).typed]).toEqual([
      line,
      true,
      expect.stringMatching(/heatpipe why -- pnpm test$/),
    ]);
  expect(says("env API_URL=1 pnpm test").why[0]).toStartWith("on your laptop: API_URL is set, but isn't listed");
  expect(says("bash -c 'pnpm test'")).toMatchObject({ verdict: "Depends on what it runs", why: [] });
});

test("in a browser, the patterns for secrets match what they do in Bun", () => {
  for (const pattern of NEVER_SENT)
    for (const name of [
      ".env",
      ".env.local",
      "env",
      "x.env",
      "a.pem",
      "pem",
      "id_rsa",
      "id_rsa.pub",
      "my_id_rsa",
      "key",
      "a.key",
      "a.keys",
      "a.p12",
    ])
      expect([pattern, name, new standIns.Glob(pattern).match(name)]).toEqual([
        pattern,
        name,
        new Bun.Glob(pattern).match(name),
      ]);
});

test("whatever is typed gets an answer", () => {
  for (const line of [
    "",
    "   ",
    "=",
    "'",
    '"pnpm test',
    "pnpm",
    "--",
    "A=1",
    "< x",
    "pnpm test && rm x",
    "é ü 🙂",
    "x".repeat(5000),
    "$(x)",
    "\\",
  ])
    for (const up of [true, false]) {
      const a = ask(line, { ms: null, up });
      expect(a.rows.length).toBeGreaterThan(0);
      expect(a.verdict).not.toBe("");
    }
});

test("paths come out as Node has them", () => {
  for (const p of [
    "a/b/../c",
    "./x",
    "/a//b/",
    "node_modules/.bin/../typescript/bin/tsc",
    "..",
    "../../a",
    "",
    ".",
    "/",
    "a/",
    "/../a",
  ]) {
    expect([p, normalize(p)]).toEqual([p, nodePath.posix.normalize(p)]);
    expect([p, basename(p)]).toEqual([p, nodePath.posix.basename(p)]);
  }
});

test("the agents: a machine gets more done, nobody runs two things at once, and all of it fits in the time", () => {
  for (let n = 1; n <= MOST; n++) {
    const [alone, helped] = [simulate(n, false), simulate(n, true)];
    expect(helped.done).toBeGreaterThan(alone.done);
    expect(helped.waiting).toBeLessThan(alone.waiting);
    for (const runs of [...alone.runs, ...helped.runs]) {
      let end = 0;
      for (const r of runs) {
        expect(r.from).toBeGreaterThanOrEqual(end);
        expect(r.begins).toBeGreaterThanOrEqual(r.from);
        expect(r.to).toBeGreaterThanOrEqual(r.begins);
        end = r.to;
      }
      expect(end).toBeLessThanOrEqual(MINUTES * 60);
    }
    for (const s of pictureOf(n).sides) expect(new Set(s.bars.map((b) => b.key)).size).toBe(s.bars.length);
  }
});

test("every link in the docs leads to a page, or to a file on GitHub that is in the repo", async () => {
  const top = nodePath.dirname(import.meta.dir);
  const pages = ["README.md", ...new Bun.Glob("docs/*.md").scanSync(top)];
  for (const file of pages) {
    const text = await Bun.file(`${top}/${file}`).text();
    for (const [, href] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const to = linkFrom(file, href!, pages);
      if (/^https?:/.test(href!)) expect(to).toBe(href!);
      else if (to.startsWith(`${REPO}/blob/main/`)) {
        const target = to.slice(`${REPO}/blob/main/`.length).split("#")[0]!;
        expect([file, href, await exists(`${top}/${target}`)]).toEqual([file, href, true]);
      } else expect([file, href, to]).toEqual([file, href, expect.stringMatching(/^(\/docs(\/[\w-]+)?)?(#.+)?$/)]);
    }
  }
  expect(linkFrom("docs/routing.md", "machines.md#the-watcher", pages)).toBe("/docs/machines#the-watcher");
  expect(linkFrom("docs/routing.md", "../README.md", pages)).toBe("/docs");
  expect(linkFrom("docs/status.md", "../DESIGN.md", pages)).toBe(`${REPO}/blob/main/DESIGN.md`);
  expect(linkFrom("README.md", "examples", pages)).toBe(`${REPO}/blob/main/examples`);
});

/** Where the page's text is, as Hero.astro's classes put it there. `seen`: the height of the window. */
function textAt(w: number, seen: number): Taken {
  const between = (least: number, x: number, most: number) => Math.min(most, Math.max(least, x));
  const gutter = between(20, w * 0.05, 72);
  if (w < 760) {
    const [switchEnds, textEnds] = w < 400 ? [372, 400] : [340, 372];
    return { gutter, switchEnds, textEnds, lineEnds: gutter + 70 };
  }
  const width = Math.min(800, w - 2 * gutter - w * 0.31);
  const title = between(44, Math.min(w * 0.061, seen * 0.105), 96);
  const text = between(17, w * 0.0135, 20);
  const titleLines = width > 12.7 * title ? 1 : width > 6.55 * title ? 2 : 3;
  const textLines = Math.ceil(84 / Math.min(28.2, width / text));
  const textEnds = between(88, seen * 0.115, 150) + titleLines * title * 1.02 + 22 + textLines * text * 1.5 + 28 + 46;
  return { gutter, switchEnds: textEnds, textEnds, lineEnds: gutter + 384 };
}

test("the picture: all of the keyboard is seen, and nothing is cut off or lies on something else, in any window", () => {
  const meets = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (let w = 320; w <= 2560; w += 20)
    for (const seen of [560, 640, 700, 740, 782, 844, 900, 1000, 1080, 1300, 1440]) {
      const h = Math.max(w >= 760 && w < 900 ? 760 : 680, seen);
      const text = textAt(w, seen);
      const s = sceneOf(w, h, text);
      const wrong = (what: string) => {
        throw new Error(`${w} by ${seen}: ${what}`);
      };
      const machine = { ...s.manifold, y: s.cores[0]!.y, h: s.manifold.y + s.manifold.h - s.cores[0]!.y };
      const laptopSays = { ...s.laptopSays, w: s.isTall ? 82 : 100, h: s.isTall ? 40 : 52 };
      const jobs = s.jobs && { ...s.jobs, w: s.isTall ? 120 : 225, h: 80 };
      // The last line of the text, with the switch in it.
      const line = { x: text.gutter, y: text.textEnds - 46, w: text.lineEnds - text.gutter, h: 46 };
      if (s.core < 14) wrong("the machine is too small to see");
      if (s.deck.y < text.textEnds) wrong("the keyboard is on the text");
      if (!s.isTall && s.deck.y + s.deck.h > h - 8) wrong("the keyboard is cut off below");
      if (!s.isTall && s.keys.some((k) => k.x < 0 || k.x + k.w > w)) wrong("the keyboard is cut off at a side");
      if (machine.x + machine.w > w || meets(machine, s.deck)) wrong("the machine");
      if (meets(laptopSays, s.deck) || meets(laptopSays, machine)) wrong("the laptop's temperature");
      if (!s.isTall && meets(laptopSays, line)) wrong("the laptop's temperature is on the switch");
      if (s.isTall && s.machineSays.y + 36 > s.laptopSays.y) wrong("the machine's name");
      if (jobs && (meets(jobs, machine) || meets(jobs, s.deck))) wrong("the commands");
      if (jobs && (jobs.x + jobs.w > w || jobs.y + jobs.h > h)) wrong("the commands are cut off");
      for (const [x, y] of s.pipes.flat()) {
        const pipe = { x: x - s.pipeWidth / 2, y: y - s.pipeWidth / 2, w: s.pipeWidth, h: s.pipeWidth };
        if (pipe.x + pipe.w > w) wrong("a pipe is cut off");
        if (y < s.manifold.y) wrong("a pipe goes into the cores");
        if (jobs && meets(jobs, pipe)) wrong("the commands are on a pipe");
        if (meets(laptopSays, pipe)) wrong("the laptop's temperature is on a pipe");
      }
    }
  // What a browser with its bars leaves of a 1440 by 900 screen.
  const s = sceneOf(1440, 782, textAt(1440, 782));
  expect([s.pitch > 48, s.jobs !== null]).toEqual([true, true]);
});

test("a link into a page of the docs leads to a heading that is there", async () => {
  const top = nodePath.dirname(import.meta.dir);
  const read = (file: string) => Bun.file(`${top}/${file}`).text();
  const headings = async (file: string) =>
    [...(await read(file)).matchAll(/^##+ (.+)$/gm)].map(([, h]) =>
      h!
        .toLowerCase()
        .replace(/[^\w\s-]/g, "")
        .replace(/\s/g, "-"),
    );
  const found: [from: string, file: string, hash: string][] = [];
  for (const from of new Bun.Glob("site/src/**/*.{astro,ts}").scanSync(top))
    for (const [, page, hash] of (await read(from)).matchAll(/"\/docs(?:\/([\w-]+))?#([\w-]+)"/g))
      found.push([from, page ? `docs/${page}.md` : "README.md", hash!]);
  for (const from of ["README.md", ...new Bun.Glob("docs/*.md").scanSync(top)])
    for (const [, to, hash] of (await read(from)).matchAll(/\]\(((?:docs\/)?[\w-]+\.md)#([\w-]+)\)/g))
      found.push([from, nodePath.join(nodePath.dirname(from), to!), hash!]);
  expect(found.length).toBeGreaterThan(0);
  for (const [from, file, hash] of found)
    expect([from, file, await headings(file)]).toEqual([from, file, expect.arrayContaining([hash])]);
});
