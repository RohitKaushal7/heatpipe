import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fakeCloud } from "./cloud/fake.ts";
import { tempDir, tempRepo } from "./fixtures.ts";

const REPO = path.resolve(import.meta.dir, "..");
const PROGRAM = path.join(REPO, `dist/test-${process.pid}/heatpipe`); // (large, and /tmp may be memory)
beforeAll(async () => {
  await mkdir(path.dirname(PROGRAM), { recursive: true });
  const r = Bun.spawnSync(["scripts/build.sh", PROGRAM], { cwd: REPO });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}, 60_000);
afterAll(() => rm(path.dirname(PROGRAM), { recursive: true, force: true }));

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
