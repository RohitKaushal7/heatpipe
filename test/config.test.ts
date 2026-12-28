import { beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { allowedOn, NoAccountError, resolveProject } from "../src/laptop/config.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

let configDir: string;
let scratch: string;
beforeAll(async () => {
  scratch = await tempDir();
  configDir = await tempDir({
    "config.toml": `
[accounts.work]
host = "work-box"
owners = ["Acme"]
folders = ["${scratch}"]

[accounts.mine]
host = "my-box"
owners = ["someone"]
`,
    "projects/shop.toml": `
repo = "github.com/acme/shop"
exclude = ["/dump.json"]
env = ["CI"]
[base]
install = "pnpm install"
packages = ["node_modules"]
`,
  });
});
const repoOf = async (url: string, files = {}) => {
  const dir = await tempRepo({ "a.txt": "a\n", ...files });
  sh(dir, "git", "remote", "add", "origin", url);
  return dir;
};

test("a repo goes to the account that lists its GitHub owner, however the address is written", async () => {
  const keys = new Set<string>();
  for (const url of [
    "git@github.com:acme/shop.git",
    "https://github.com/Acme/Shop",
    "ssh://git@github.com/acme/shop.git",
  ]) {
    const r = await resolveProject(await repoOf(url), configDir);
    expect([r.account.name, r.account.host, r.project.name]).toEqual(["work", "work-box", "shop"]);
    keys.add(r.key);
  }
  expect(keys.size).toBe(1);
  expect((await resolveProject(await repoOf("git@github.com:someone/x.git"), configDir)).account.host).toBe("my-box");
});

test("a project's own settings are found by its repo", async () => {
  const { project } = await resolveProject(await repoOf("git@github.com:acme/shop.git"), configDir);
  expect(project).toEqual({
    name: "shop",
    exclude: ["/dump.json"],
    env: ["CI"],
    branch: "main",
    base: { install: "pnpm install", warm: undefined, packages: ["node_modules"], kept: [], deps: [] },
  });
});

test("a repo can carry its settings itself", async () => {
  const dir = await repoOf("git@github.com:acme/other.git", { "heatpipe.toml": 'exclude = ["big/"]\n' });
  expect((await resolveProject(dir, configDir)).project).toMatchObject({
    name: "other",
    exclude: ["big/"],
    base: null,
  });
});

test("a plain folder goes to the account that lists a parent folder", async () => {
  await write(scratch, { "film one/render.mjs": "x\n" });
  const r = await resolveProject(path.join(scratch, "film one"), configDir);
  expect([r.account.name, r.project.name, r.project.base]).toEqual(["work", "film-one", null]);
});

test("anything else is refused, with the line to add", async () => {
  const repo = await resolveProject(await repoOf("git@github.com:stranger/x.git"), configDir).catch((e) => e);
  expect(repo).toBeInstanceOf(NoAccountError);
  expect(repo.message).toContain('owners = ["stranger"]');
  const dir = await tempDir();
  const folder = await resolveProject(dir, configDir).catch((e) => e);
  expect(folder.message).toContain(`folders = ["${dir}"]`);
  expect(folder.message).toContain(path.join(configDir, "config.toml"));
});

test("a repo inside a listed folder still goes by its owner", async () => {
  const dir = path.join(scratch, "theirs");
  await write(dir, { "a.txt": "a\n" });
  sh(dir, "git", "init", "-q");
  sh(dir, "git", "remote", "add", "origin", "git@github.com:stranger/x.git");
  await expect(resolveProject(dir, configDir)).rejects.toThrow("stranger");
});

test("a folder sent along has to belong to the same account", async () => {
  const { account } = await resolveProject(await repoOf("git@github.com:acme/shop.git"), configDir);
  await allowedOn(account, scratch, configDir);
  await expect(allowedOn(account, await repoOf("git@github.com:someone/x.git"), configDir)).rejects.toThrow(
    "[accounts.mine]",
  );
  await expect(allowedOn(account, await tempDir(), configDir)).rejects.toThrow("folders = ");
});

test("no config at all says what to write", async () => {
  const e = await resolveProject(await tempDir(), await tempDir()).catch((e) => e);
  expect(e.message).toContain("[accounts.");
});

test("git's own environment, as set inside a hook, doesn't change whose folder it is", async () => {
  const mine = await repoOf("git@github.com:acme/shop.git");
  const theirs = await repoOf("git@github.com:stranger/x.git");
  process.env.GIT_DIR = path.join(mine, ".git");
  try {
    await expect(resolveProject(theirs, configDir)).rejects.toThrow("stranger");
    await Bun.sleep(50);
  } finally {
    delete process.env.GIT_DIR;
  }
});
