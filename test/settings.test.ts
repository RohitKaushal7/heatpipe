import { expect, test } from "bun:test";
import { addAccount, addOwnAccount, type CloudAccount, readAccounts, readSettings, readWaitingCosts, resolveProject } from "../src/laptop/config.ts"; // biome-ignore format: a line
import { detectProject } from "../src/laptop/detect.ts";
import { known, type Part } from "../src/laptop/settings.ts";
import { sh, tempDir, tempRepo, write } from "./fixtures.ts";

// Whoever opens a file that heatpipe wrote finds every setting there is in it, with what it does. Nobody has to look for one in the docs.

const WORK: CloudAccount = {
  ...{ name: "work", owners: ["acme"], folders: [], cloud: "digitalocean", region: "blr1", size: "c-16" },
  ...{ monthlyLimit: 50, idleMinutes: 10, maxRunHours: 6 },
};
const more = { maxMachines: 1, extraAfter: 5, extraIdleMinutes: 2 };
/** The settings in a piece of such a file, each with whether it counts, and its explanation. */
function settingsIn(text: string): Map<string, { isOn: boolean; about: string }> {
  const all = new Map<string, { isOn: boolean; about: string }>();
  let above = "";
  for (const line of text.split("\n")) {
    const m = /^(# )?([a-z_]+) = (?:"(?:[^"\\]|\\.)*"|\[[^\]]*\]|[\w.]+)(?: +# (.*))?$/.exec(line);
    if (m) all.set(m[2]!, { isOn: !m[1], about: m[3] ?? above });
    above = line.startsWith("# ") && !m ? line.slice(2, -1) : "";
  }
  return all;
}
const section = (text: string, head: string) => (text.split(`${head}\n`)[1] ?? "").split(/\n(?=\n|(?:# )?\[)/)[0]!;
function expectAll(text: string, part: Part, not: string[] = []): Map<string, { isOn: boolean; about: string }> {
  const there = settingsIn(text);
  expect([part, [...there.keys()].toSorted()]).toEqual([
    part,
    known(part)
      .filter((k) => !not.includes(k))
      .toSorted(),
  ]);
  for (const [key, { about }] of there) expect([key, about.length > 8]).toEqual([key, true]);
  return there;
}

test("config.toml has everything that can be set in it, with its value and what it does", async () => {
  const dir = await tempDir();
  await addAccount(dir, WORK);
  await addAccount(dir, { ...WORK, name: "home", cloud: "oracle", size: "e5-16-32", disk: 50, maxMachines: 3 });
  const text = await Bun.file(`${dir}/config.toml`).text();
  expect([...expectAll(text.split("[accounts.work]")[0]!, "top").values()].every((s) => s.isOn)).toBe(true);
  expect([(await readSettings(dir)).keepOutput, await readWaitingCosts(dir)]).toEqual([true, 0.2]);
  const work = expectAll(section(text, "[accounts.work]"), "cloud", ["disk"]); // (there each size has its own)
  expect([...work.values()].every((s) => s.isOn)).toBe(true);
  expectAll(section(text, "[accounts.home]"), "cloud");
  expect(await readAccounts(dir)).toEqual([
    { ...WORK, ...more },
    { ...WORK, name: "home", cloud: "oracle", size: "e5-16-32", disk: 50, ...more, maxMachines: 3 },
  ]);
  for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(140);
});

test("so does what is written for a machine of one's own: what has no value is there as a comment", async () => {
  const dir = await tempDir();
  const desk = { name: "desk", host: "desk", owners: ["acme"], folders: [] };
  await addOwnAccount(dir, desk);
  await addOwnAccount(dir, { ...desk, name: "big", host: "big", memory: 32, cpus: 12 });
  const text = await Bun.file(`${dir}/config.toml`).text();
  expectAll(text.split("[accounts.desk]")[0]!, "top");
  const on = (name: string) =>
    [...expectAll(section(text, `[accounts.${name}]`), "own")].flatMap(([key, { isOn }]) => (isOn ? [key] : []));
  expect(on("desk")).toEqual(["host", "owners", "folders"]);
  expect(on("big")).toEqual(["host", "owners", "folders", "memory", "cpus"]);
  expect(await readAccounts(dir)).toEqual([desk, { ...desk, name: "big", host: "big", memory: 32, cpus: 12 }]);
});

const stateRoot = await tempDir();
const has: Record<string, string> = { node: "22.23.2", pnpm: "11.1.2" };
const detect = (root: string, isCarried = false) =>
  detectProject(root, { stateRoot, isCarried, here: async (tool) => has[tool] ?? null });
const PNPM = { "package.json": '{"scripts":{"test":"vitest run"}}', "pnpm-lock.yaml": "x\n" };
const NODE_TOOLS = known("tools").filter((k) => k !== "apt" && k !== "script");

test("a project's file has everything that can be set for it, and means the same as without it", async () => {
  const root = await tempRepo(PNPM);
  sh(root, "git", "remote", "add", "origin", "git@github.com:acme/shop.git");
  const { toml } = await detect(root);
  const text = `repo = "github.com/acme/shop"   # the repo that this is for\n${toml}`;
  const top = expectAll(text.split("\n\n")[0]!, "project", ["folder"]);
  expect([...top].filter(([, s]) => !s.isOn).map(([key]) => key)).toEqual(["name"]);
  expectAll(section(text, "[base]"), "base");
  const tools = settingsIn(section(text, "[tools]"));
  expect([...tools.keys()]).toEqual(["node", "pnpm", "apt", "script"]);
  for (const tool of NODE_TOOLS) expect(text).toMatch(new RegExp(`# .*\\b${tool}\\b`)); // (named, though not one by one)
  expectAll(section(text, "[route]"), "route");
  for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(140);

  const configDir = await tempDir({ "config.toml": '[accounts.a]\nhost = "h"\nowners = ["acme"]\n' });
  await write(configDir, { "projects/shop.toml": text });
  const { project } = await resolveProject(root, configDir);
  expect(project).toMatchObject({
    ...{ name: "shop", exclude: [], env: [], branch: "main" },
    route: {
      ...{ commands: ["pnpm test"], renders: [], needs: [], brings: [] },
      ...{ hereUnder: 20_000, alwaysHereUnder: 5000, maxSend: 10_000_000 },
    },
    tools: { apt: [], script: null },
  });
});

test("one that heatpipe doesn't recognise has them all as comments, to be filled in", async () => {
  const root = await tempRepo({ "notes.txt": "x\n" });
  const { toml } = await detect(root);
  for (const part of ["base", "route"] as const) {
    const its = expectAll(section(toml, `# [${part}]`), part);
    expect([...its.values()].some((s) => s.isOn)).toBe(false);
  }
  expect([...settingsIn(section(toml, "# [tools]")).keys()]).toEqual(["node", "apt", "script"]);
  // Without the # they are a good configuration.
  const configDir = await tempDir({ "config.toml": '[accounts.a]\nhost = "h"\nowners = ["acme"]\n' });
  sh(root, "git", "remote", "add", "origin", "git@github.com:acme/shop.git");
  const filled = toml.replace(/^# (?=\[|[a-z_]+ = )(?!script)/gm, "");
  await write(configDir, { "projects/shop.toml": `repo = "github.com/acme/shop"\n${filled}` });
  const { project } = await resolveProject(root, configDir);
  expect([project.base?.install, project.route?.commands.length]).toEqual(["npm ci", 1]);
});

test("a file that lies in the project itself leaves out what only one's own may say, and says so", async () => {
  const dir = await tempDir({ ...PNPM });
  const { toml } = await detect(dir, true);
  await write(dir, { "heatpipe.toml": toml });
  const configDir = await tempDir({ "config.toml": `[accounts.a]\nhost = "h"\nfolders = [${JSON.stringify(dir)}]\n` });
  const { project } = await resolveProject(dir, configDir); // (it would be refused with one of them)
  expect(project.route?.commands).toEqual(["pnpm test"]);
  expect(toml).toMatch(/# .*env, needs and script.*projects/);
  expect([...settingsIn(toml).keys()].filter((k) => ["env", "needs", "script"].includes(k))).toEqual([]);
});

test("the examples show every setting too", async () => {
  const read = (name: string) => Bun.file(new URL(`../examples/${name}`, import.meta.url)).text();
  const [config, project] = [await read("config.toml"), await read("pnpm-monorepo.toml")];
  const has = (text: string, key: string) =>
    new RegExp(`^(# )?${key} = .*#|^# .*\\b${key}\\b|#.*\\b${key}\\b`, "m").test(text);
  for (const part of ["top", "cloud", "own"] as const)
    for (const key of known(part)) expect([part, key, has(config, key)]).toEqual([part, key, true]);
  for (const part of ["project", "base", "tools", "route"] as const)
    for (const key of known(part)) expect([part, key, has(project, key)]).toEqual([part, key, true]);
});
