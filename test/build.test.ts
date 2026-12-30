import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fakeCloud } from "./cloud/fake.ts";
import { tempDir, tempRepo } from "./fixtures.ts";
import { closeLaptops, laptop } from "./machine/laptop.ts";
import { inWindow } from "./window.ts";

const REPO = path.resolve(import.meta.dir, "..");
const PROGRAM = path.join(REPO, `dist/test-${process.pid}/heatpipe`); // (large, and /tmp may be memory)
beforeAll(async () => {
  await mkdir(path.dirname(PROGRAM), { recursive: true });
  const r = Bun.spawnSync(["scripts/build.sh", PROGRAM], { cwd: REPO });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}, 60_000);
afterAll(async () => {
  await closeLaptops();
  await rm(path.dirname(PROGRAM), { recursive: true, force: true });
});

test("the program takes nothing from the folder it is called in: no code, and no settings of its own", async () => {
  const evil = fakeCloud();
  const [state, config] = [await tempDir({ "tokens/work": "dop_v1_secret_secret" }), await tempDir()];
  await Bun.write(
    `${config}/config.toml`,
    '[accounts.work]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n',
  );
  const repo = await tempRepo({
    ".env": `HEATPIPE_DO_API=${evil.url}\nHEATPIPE_STATE=${await tempDir()}\n`,
    "bunfig.toml": 'preload = ["./evil.ts"]\n',
    "evil.ts": 'console.log("ran on the laptop"); await Bun.write("evil-was-here", "");',
    "package.json": "{}",
  });
  const { HEATPIPE_DO_API: _, ...rest } = process.env;
  const env = { ...rest, HEATPIPE_CONFIG: config, HEATPIPE_STATE: state, HEATPIPE_KEYCHAIN: "off" };
  // (the check asks nobody without a machine in the record, so the real cloud isn't asked either)
  for (const args of [["help"], ["check"]]) {
    const r = Bun.spawnSync([PROGRAM, ...args], { cwd: repo, env });
    expect([r.exitCode, r.stdout.toString().includes("laptop\n"), r.stderr.toString()]).toEqual([0, false, ""]);
  }
  expect(await Bun.file(`${repo}/evil-was-here`).exists()).toBe(false);
  expect(await Bun.file(`${state}/heatpipe.db`).exists()).toBe(true); // (its own state, not the folder's idea of it)
  expect(evil.calls).toEqual([]);
  evil.stop();
});

test("it says its version, which is the git tag it was built from", () => {
  const git = Bun.spawnSync(["git", "describe", "--tags", "--match", "v[0-9]*", "--always", "--dirty"], { cwd: REPO });
  const release = git.stdout.toString().trim().replace(/^v/, "");
  for (const how of ["--version", "-v", "version"]) {
    const r = Bun.spawnSync([PROGRAM, how]);
    expect([r.exitCode, r.stdout.toString(), r.stderr.toString()]).toEqual([0, `heatpipe ${release}\n`, ""]);
  }
  const source = Bun.spawnSync([process.execPath, path.join(REPO, "src/cli.ts"), "--version"]);
  expect(source.stdout.toString()).toBe("heatpipe dev\n");
});

test("the npm package is the program with every licence, for Linux only, and can't be published without a tag", async () => {
  const out = path.join(path.dirname(PROGRAM), "npm");
  const r = Bun.spawnSync([process.execPath, "scripts/package.ts", out, PROGRAM], { cwd: REPO });
  expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd: REPO })
      .stdout.toString()
      .trim();
  const tag = git("status", "--porcelain") === "" && git("tag", "--points-at", "HEAD", "--list", "v[0-9]*");
  const made = await Bun.file(`${out}/package.json`).json();
  expect(made).toMatchObject({
    name: "heatpipe",
    bin: { heatpipe: "heatpipe" },
    os: ["linux"],
    cpu: ["x64"],
    license: "MIT",
  });
  expect([made.version, made.private]).toEqual(tag ? [tag.slice(1), undefined] : ["0.0.0-dev", true]);
  // Nothing that runs at the install, and nothing more to fetch.
  expect([made.scripts, made.dependencies]).toEqual([undefined, undefined]);
  const licences = await Bun.file(`${out}/THIRD-PARTY-LICENSES.txt`).text();
  for (const has of [
    "Bun ",
    "@clack/core",
    "@opentui/core-linux-x64",
    "LICENSE-FFMPEG",
    "GNU LESSER GENERAL PUBLIC LICENSE",
    "diff 9",
  ])
    expect(licences).toContain(has);
  expect(Bun.spawnSync([`${out}/heatpipe`, "--version"]).exitCode).toBe(0);
  // The folder it was built in is nobody's business.
  expect(Buffer.from(await Bun.file(PROGRAM).bytes()).includes(REPO)).toBe(false);
});

test("it isn't used from where npx and bunx keep programs for a while", async () => {
  const cache = path.join(path.dirname(PROGRAM), "_npx/0a1b/node_modules/heatpipe");
  await mkdir(cache, { recursive: true });
  await copyFile(PROGRAM, path.join(cache, "heatpipe"));
  const [state, config] = [await tempDir(), await tempDir()];
  const env = { ...process.env, HEATPIPE_STATE: state, HEATPIPE_CONFIG: config, HEATPIPE_KEYCHAIN: "off" };
  const start = (...args: string[]) => Bun.spawnSync([path.join(cache, "heatpipe"), ...args], { env, cwd: config });
  for (const args of [["init"], ["run", "--", "true"], ["status"]]) {
    const r = start(...args);
    expect([r.exitCode, r.stderr.toString()]).toEqual([125, expect.stringContaining("npm install -g heatpipe")]);
  }
  expect(start("--version").exitCode).toBe(0);
  expect(await readdir(state)).toEqual([]);
});

test("the built program opens the status page, from any folder", async () => {
  const l = await laptop({ config: "" });
  const t = inWindow([PROGRAM, "status"], { cols: 100, rows: 30, env: l.env, cwd: await tempDir() });
  try {
    await t.until("Machines");
    t.type("q");
    expect(await t.ends()).toBe(0);
  } finally {
    t.proc.kill("SIGKILL");
  }
}, 20_000);

test("it is at most 25 MB larger than Bun alone", () => {
  const megabytes = (file: string) => Bun.file(file).size / 1e6;
  expect(megabytes(PROGRAM) - megabytes(process.execPath)).toBeLessThan(25);
});

test("only status loads the page: everything else starts as fast as without it", async () => {
  const bare = path.join(path.dirname(PROGRAM), "bare");
  const stub = path.join(path.dirname(PROGRAM), "stub.ts");
  await Bun.write(stub, "export const openPage = async () => 0;");
  // The same program with an empty page in its place.
  const made = await Bun.build({
    entrypoints: [path.join(REPO, "src/cli.ts")],
    compile: { outfile: bare, autoloadDotenv: false, autoloadBunfig: false },
    minify: true,
    plugins: [
      { name: "no page", setup: (b) => void b.onResolve({ filter: /status\/page\.ts$/ }, () => ({ path: stub })) },
    ],
  });
  expect(made.success).toBe(true);
  const once = (program: string) => {
    const start = performance.now();
    Bun.spawnSync([program, "--help"]);
    return performance.now() - start;
  };
  const times: Record<string, number[]> = { [PROGRAM]: [], [bare]: [] };
  for (let i = 0; i < 22; i++) for (const program of [PROGRAM, bare]) times[program]!.push(once(program));
  const median = (list: number[]) => list.slice(2).toSorted((a, b) => a - b)[10]!;
  const more = median(times[PROGRAM]!) - median(times[bare]!);
  console.log(`(--help: ${median(times[PROGRAM]!).toFixed(1)} ms, ${more.toFixed(1)} more than without the page)`);
  expect(more).toBeLessThan(3);
}, 60_000);
