import { afterEach, expect, test } from "bun:test";
import { buildBaseOn, missingBase, refuseHidden } from "../src/laptop/base.ts";
import { resolveProject } from "../src/laptop/config.ts";
import { openDb } from "../src/laptop/db.ts";
import { LinkLostError, type ProjectLink } from "../src/laptop/link.ts";
import { takeSnapshot } from "../src/laptop/snapshot.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

const NAMES = ["HEATPIPE_STATE", "HEATPIPE_CONFIG", "HEATPIPE_KEYCHAIN"];
const before = NAMES.map((k) => process.env[k]);
afterEach(() => {
  for (const [i, k] of NAMES.entries()) {
    if (before[i] === undefined) delete process.env[k];
    else process.env[k] = before[i];
  }
});

/** A project with a base, and a machine that answers its build as told. */
async function start(answers: object[]) {
  const [state, configDir] = await Promise.all([tempDir(), tempDir()]);
  Object.assign(process.env, { HEATPIPE_STATE: state, HEATPIPE_CONFIG: configDir, HEATPIPE_KEYCHAIN: "off" });
  await write(configDir, {
    "config.toml": '[accounts.work]\nhost = "h"\nowners = ["acme"]\n',
    "projects/app.toml": 'repo = "gitlab.com/acme/app"\n[base]\ninstall = "true"\n',
  });
  const dir = await tempRepo({ "a.txt": "a\n" });
  sh(dir, "git", "remote", "add", "origin", "git@gitlab.com:acme/app.git");
  sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  const p = await resolveProject(dir, configDir);
  const asked: object[] = [];
  const link = {
    project: { key: p.key, name: "app" },
    hello: { t: "hello", runner: "r", have: { commits: [], shallow: [] }, base: null },
    wire: { send: async (msg: object) => asked.push(msg) > 0 },
    frames: (async function* () {
      for (const msg of answers) yield { msg, body: new Uint8Array(), bytes: 0 };
    })(),
    close() {},
  } as unknown as ProjectLink;
  const build = async () => {
    const want = await missingBase(dir, p);
    return want !== null && (await buildBaseOn(link, p, want, { log() {} })) !== null;
  };
  return { db: openDb(state), asked, build };
}

test("a connection lost while a base is built says nothing about the base", async () => {
  const s = await start([]);
  await expect(s.build()).rejects.toThrow(LinkLostError);
  expect(s.db.broken()).toEqual([]);
});

test("a base that can't be built is left alone for an hour, and then tried again", async () => {
  const s = await start([{ t: "error", code: "base", message: "the registry is down" }]);
  await expect(s.build()).rejects.toThrow("the registry is down");
  const [b] = s.db.broken();
  expect(b).toMatchObject({ error: "the registry is down" });
  const asked = s.asked.length;
  expect(await s.build()).toBe(false);
  expect(s.asked.length).toBe(asked);
  s.db.baseBroke(b!.project, b!.base, b!.error, Date.now() - 61 * 60_000);
  await s.build().catch(() => {}); // (nothing answers any more, but it was asked)
  expect(s.asked.length).toBeGreaterThan(asked);
});

test("a kept folder that would hide files of the project is refused, by the file's name", async () => {
  const dir = await tempRepo({ "data/x.txt": "x", "src/a.ts": "a", "data-2/y": "y" });
  await write(dir, { "new/n.txt": "n" });
  const { ctx, tree, root } = await takeSnapshot(dir, { stateRoot: await tempDir() });
  const check = (...kept: string[]) => refuseHidden(ctx, tree, { packages: [], kept, deps: [] }, { name: "app", root });
  for (const kept of [
    "data",
    "data/",
    "./data",
    "data/x.txt",
    "new",
    ".",
    "/w/app/data",
    `${root}/data`,
    "src/../data",
  ])
    await expect(check(kept)).rejects.toThrow(/hide (data\/x\.txt|new\/n\.txt|data-2\/y),/);
  await check("dat", "node_modules/.cache", "~/data", "/tmp/data", "/w/other/data");
});
