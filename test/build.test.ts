import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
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
