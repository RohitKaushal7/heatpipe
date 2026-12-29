import { expect, test } from "bun:test";
import path from "node:path";
import { type ImageEntry, openDb } from "../src/laptop/db.ts";
import { readSetup } from "../src/status/setup.ts";
import { tempDir } from "./fixtures.ts";

const CONFIG = `
keep_output = false
[accounts.desk]
host = "desk"
owners = ["acme"]
[accounts.work]
cloud = "digitalocean"
owners = ["acme"]
region = "blr1"
size = "c-16"
`;
const image = (o: Partial<ImageEntry>): ImageEntry => ({
  ...{ name: "one", account: "work", id: "1", state: "ready", madeAt: 1, bytes: 1, minDisk: 1, region: "blr1" },
  ...{ holds: { bases: {}, setup: {} } },
  ...o,
});

test("what is written down and what the record has about it, without a token's value", async () => {
  const configDir = await tempDir({
    "config.toml": CONFIG,
    "projects/shop.toml": 'repo = "github.com/acme/shop"\n',
    "allowed.json": '[{"account":"work","repo":"github.com/friend/tool"}]',
  });
  const [stateRoot, share] = [await tempDir({ "tokens/work": "dop_v1_secret" }), await tempDir({ "made.json": "{}" })];
  const db = openDb(stateRoot);
  db.addImage(image({ name: "one", holds: { bases: { "old-11111111": "a" }, setup: {} } }));
  db.addImage(image({ name: "two", madeAt: 2, holds: { bases: { "shop-22222222": "b" }, setup: {} } }));
  db.addImage(image({ name: "wip", madeAt: 3, state: "saving", holds: { bases: { "new-33333333": "c" }, setup: {} } }));
  const carried = await tempDir({ "heatpipe.toml": "" });
  db.ranIn("tool-44444444", { root: carried, origin: "github.com/acme/tool" });
  const got = await readSetup({ db, configDir, stateRoot, share });
  expect(got).toMatchObject({
    ...{ file: path.join(configDir, "config.toml"), mistake: null, routing: "on", keepsOutput: false },
    ...{
      record: stateRoot,
      images: { work: { madeAt: 2, bases: ["shop-22222222"] } },
      tokens: { work: path.join(stateRoot, "tokens/work") },
    },
    ...{ allowed: [{ account: "work", repo: "github.com/friend/tool" }] },
  });
  expect(got.accounts!.map((a) => a.name)).toEqual(["desk", "work"]);
  expect(got.projects.map((p) => p.name)).toEqual(["shop", "tool"]);
  expect(JSON.stringify(got)).not.toContain("dop_v1");
  await Bun.write(path.join(share, "off"), "");
  expect((await readSetup({ db, configDir, stateRoot, share })).routing).toBe("off");
});

test("nothing set up yet, and a config.toml that can't be read", async () => {
  const [stateRoot, share] = [await tempDir(), await tempDir()];
  const db = openDb(stateRoot);
  const none = await readSetup({ db, configDir: await tempDir(), stateRoot, share });
  expect(none).toMatchObject({ file: null, accounts: [], mistake: null, projects: [], routing: null, tokens: {} });
  const configDir = await tempDir({ "config.toml": '[accounts.work]\ncloud = "digitalocean"\nsizes = "c-16"\n' });
  const odd = await readSetup({ db, configDir, stateRoot, share });
  expect(odd.accounts).toBeNull();
  expect(odd.mistake).toMatch(/^accounts\.work: "sizes" isn't a setting/);
});
