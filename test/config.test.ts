import { beforeAll, expect, test } from "bun:test";
import { chmod, symlink } from "node:fs/promises";
import path from "node:path";
import {
  addAccount,
  addAllowed,
  addOwnAccount,
  allowedOn,
  type CloudAccount,
  listProjects,
  moreOf,
  NoAccountError,
  type Resolved,
  readAccounts,
  readAllowed,
  readSettings,
  readWaitingCosts,
  resolveProject,
  withOwnAccount,
} from "../src/laptop/config.ts";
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
const hostOf = (r: Resolved) => ("host" in r.account ? r.account.host : null);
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
    expect([r.account.name, hostOf(r), r.project.name]).toEqual(["work", "work-box", "shop"]);
    keys.add(r.key);
  }
  expect(keys.size).toBe(1);
  expect((await resolveProject(await repoOf("git@github.com:someone/x.git"), configDir)).account).toMatchObject({
    host: "my-box",
  });
});

test("a project's own settings are found by its repo", async () => {
  const { project } = await resolveProject(await repoOf("git@github.com:acme/shop.git"), configDir);
  expect(project).toEqual({
    name: "shop",
    exclude: ["/dump.json"],
    env: ["CI"],
    branch: "main",
    tools: null,
    route: null,
    file: path.join(configDir, "projects/shop.toml"),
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
  await allowedOn([account], scratch, configDir);
  await expect(allowedOn([account], await repoOf("git@github.com:someone/x.git"), configDir)).rejects.toThrow(
    "[accounts.mine]",
  );
  await expect(allowedOn([account], await tempDir(), configDir)).rejects.toThrow("folders = ");
});

test("no config at all says what to do", async () => {
  const e = await resolveProject(await tempDir(), await tempDir()).catch((e) => e);
  expect(e.message).toContain("heatpipe init");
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

test("an account on a cloud, with what it doesn't say filled in", async () => {
  const dir = await tempDir({
    "config.toml": `[accounts.work]
cloud = "digitalocean"
region = "blr1"
size = "c-16"
owners = ["acme"]

[accounts.big]
cloud = "digitalocean"
region = "fra1"
size = "c-32"
monthly_limit = 200
idle_minutes = 5
max_run_hours = 12
max_machines = 3
extra_after = 8
extra_idle_minutes = 1
`,
  });
  expect(await readAccounts(dir)).toEqual([
    {
      ...{ name: "work", owners: ["acme"], folders: [], cloud: "digitalocean", region: "blr1", size: "c-16" },
      ...{ monthlyLimit: 50, idleMinutes: 10, maxRunHours: 6 },
    },
    {
      ...{ name: "big", owners: [], folders: [], cloud: "digitalocean", region: "fra1", size: "c-32" },
      ...{ monthlyLimit: 200, idleMinutes: 5, maxRunHours: 12 },
      ...{ maxMachines: 3, extraAfter: 8, extraIdleMinutes: 1 },
    },
  ]);
  // One that says nothing of it has one machine at a time.
  const [work, big] = (await readAccounts(dir)) as CloudAccount[];
  expect(moreOf(work!)).toEqual({ maxMachines: 1, extraAfter: 5, extraIdleMinutes: 2 });
  expect(moreOf(big!)).toEqual({ maxMachines: 3, extraAfter: 8, extraIdleMinutes: 1 });
});

const mistakes: [string, string, string][] = [
  ["both a host and a cloud", 'host = "x"\ncloud = "digitalocean"', "host"],
  ["neither", 'owners = ["acme"]', "cloud"],
  ["a cloud it doesn't know", 'cloud = "clouds-r-us"\nregion = "a"\nsize = "b"', "clouds-r-us"],
  ["no region", 'cloud = "digitalocean"\nsize = "c-16"', "region"],
  ["a cloud's settings on a host", 'host = "x"\nsize = "c-16"', "size"],
  [
    "a limit that is no number",
    'cloud = "digitalocean"\nregion = "a"\nsize = "b"\nmonthly_limit = "50"',
    "monthly_limit",
  ],
  ["runs longer than a machine may live", 'cloud = "digitalocean"\nregion = "a"\nsize = "b"\nmax_run_hours = 23', "22"],
  ["no idle time at all", 'cloud = "digitalocean"\nregion = "a"\nsize = "b"\nidle_minutes = 0', "idle_minutes"],
  ["no machine at all", 'cloud = "digitalocean"\nregion = "a"\nsize = "b"\nmax_machines = 0', "max_machines"],
  ["half a machine", 'cloud = "digitalocean"\nregion = "a"\nsize = "b"\nmax_machines = 1.5', "a whole number"],
  ["a second machine at once", 'cloud = "digitalocean"\nregion = "a"\nsize = "b"\nextra_after = 0', "extra_after"],
  ["several of one's own machine", 'host = "x"\nmax_machines = 2', "max_machines"],
];
for (const [what, toml, names] of mistakes)
  test(`a mistake in an account is named: ${what}`, async () => {
    const dir = await tempDir({ "config.toml": `[accounts.work]\n${toml}\n` });
    await expect(readAccounts(dir)).rejects.toThrow(names);
  });

test("[tools]: versions, system packages, and a script beside the configuration", async () => {
  const dir = await tempDir({
    "config.toml": '[accounts.work]\nhost = "x"\nowners = ["acme"]\n',
    "projects/shop.toml": `repo = "github.com/acme/shop"
[tools]
node = "22.23.2"
pnpm = "11.1.2"
apt = ["ffmpeg", "jq"]
script = "shop.tools.sh"
`,
    "projects/shop.tools.sh": "echo hello\n",
  });
  const { project } = await resolveProject(await repoOf("git@github.com:acme/shop.git"), dir);
  expect(project.tools).toEqual({
    versions: { node: "22.23.2", pnpm: "11.1.2" },
    apt: ["ffmpeg", "jq"],
    script: "echo hello\n",
  });
  const mistakes: [string, string][] = [
    ['ndoe = "22"', "ndoe"],
    ['script = "nowhere.sh"', "nowhere.sh"],
    ['apt = ["ffmpeg; rm -rf /"]', "ffmpeg; rm"],
    ['node = "--help"', "--help"],
    ["node = 22", "node"],
  ];
  for (const [line, names] of mistakes) {
    await write(dir, { "projects/shop.toml": `repo = "github.com/acme/shop"\n[tools]\n${line}\n` });
    await expect(resolveProject(await repoOf("git@github.com:acme/shop.git"), dir)).rejects.toThrow(names);
  }
});

test("a repo's own heatpipe.toml can't ask for your environment, nor for a script that runs as root", async () => {
  for (const [toml, names] of [
    ['env = ["AWS_SECRET"]', "env"],
    ['[tools]\nscript = "setup.sh"', "script"],
  ] as const) {
    const dir = await repoOf("git@github.com:acme/other.git", { "heatpipe.toml": `${toml}\n` });
    const e = await resolveProject(dir, configDir).catch((e) => e);
    expect(e.message).toContain(names);
    expect(e.message).toContain("projects/other.toml"); // (where it belongs)
  }
  const fine = await repoOf("git@github.com:acme/other.git", {
    "heatpipe.toml": '[tools]\nnode = "22"\napt = ["jq"]\n',
  });
  expect((await resolveProject(fine, configDir)).project.tools).toMatchObject({
    versions: { node: "22" },
    apt: ["jq"],
  });
});

test("nor can it lay a kept folder over the system's own, or have a package removed", async () => {
  const refused: [string, string][] = [
    ['[base]\nkept = ["/usr/local/sbin"]', "/usr/local/sbin"],
    ['[base]\nkept = ["~/../../usr/bin"]', "usr/bin"],
    ['[base]\nkept = ["../other"]', "../other"],
    ['[base]\nkept = ["/tmp/../etc"]', "etc"],
    ['[base]\nkept = ["/tmp"]', "/tmp"],
    ['[tools]\napt = ["nftables-"]', "nftables-"],
  ];
  for (const [toml, names] of refused) {
    const dir = await repoOf("git@github.com:acme/other.git", { "heatpipe.toml": `${toml}\n` });
    await expect(resolveProject(dir, configDir)).rejects.toThrow(names);
  }
  const fine = await repoOf("git@github.com:acme/other.git", {
    "heatpipe.toml": '[base]\nkept = ["~/.cache/x", "/tmp/tsx-7700", "node_modules/.cache"]\n[tools]\napt = ["g++"]\n',
  });
  expect((await resolveProject(fine, configDir)).project.base?.kept.length).toBe(3);
  // A package's removal isn't for anybody's file to ask.
  const own = await tempDir({
    "config.toml": '[accounts.work]\nhost = "x"\nowners = ["acme"]\n',
    "projects/shop.toml": 'repo = "github.com/acme/shop"\n[tools]\napt = ["nftables-"]\n',
  });
  await expect(resolveProject(await repoOf("git@github.com:acme/shop.git"), own)).rejects.toThrow("nftables-");
});

test("what a repo's own file may not say can be said in one's own, which then counts alone", async () => {
  const repo = await repoOf("git@github.com:acme/app.git", { "heatpipe.toml": 'env = ["TOKEN"]\n' });
  const plain = await tempRepo({ "a.txt": "a" });
  const dir = await tempDir({
    "config.toml": `[accounts.work]\nhost = "x"\nowners = ["acme"]\nfolders = ["${plain}"]\n`,
  });
  await expect(resolveProject(repo, dir)).rejects.toThrow("projects/app.toml");
  await write(dir, {
    "projects/app.toml": 'repo = "github.com/acme/app"\nenv = ["TOKEN"]\n',
    "projects/plain.toml": `folder = "${plain}"\nenv = ["OTHER"]\n`, // (one without an origin goes by its folder)
  });
  expect((await resolveProject(repo, dir)).project.env).toEqual(["TOKEN"]);
  expect((await resolveProject(plain, dir)).project).toMatchObject({ name: "plain", env: ["OTHER"] });
});

/** A project's configuration with these lines, and what comes of it. */
async function routeOf(lines: string, o: { carried?: string; from?: (dir: string) => string | Promise<string> } = {}) {
  const [configDir, dir] = [await tempDir(), await tempRepo({ "sub/a.txt": "a\n" })];
  sh(dir, "git", "remote", "add", "origin", "git@github.com:acme/app.git");
  await write(configDir, { "config.toml": '[accounts.work]\nhost = "h"\nowners = ["acme"]\n' });
  if (o.carried === undefined)
    await write(configDir, { "projects/app.toml": `repo = "github.com/acme/app"\n${lines}` });
  else await write(dir, { "heatpipe.toml": o.carried });
  const r = await resolveProject((await o.from?.(dir)) ?? dir, configDir);
  return { dir, route: r.project.route, root: r.root, key: r.key };
}

test("which commands are heavy, with what is usual for the rest", async () => {
  expect((await routeOf("")).route).toBeNull();
  expect((await routeOf('[route]\ncommands = ["pnpm test"]\n')).route).toEqual({
    ...{ commands: ["pnpm test"], renders: [], needs: [], brings: [] },
    ...{ hereUnder: 20_000, alwaysHereUnder: 5000, maxSend: 10_000_000 },
  });
  const all = `[route]\ncommands = ["tsc"]\nrenders = ["ffmpeg"]\nneeds = [".env.test"]\nbrings = ["coverage/"]\nhere_under = 0\nalways_here_under = 1.5\nmax_send = 2.5\n`;
  expect((await routeOf(all)).route).toEqual({
    ...{ commands: ["tsc"], renders: ["ffmpeg"], needs: [".env.test"], brings: ["coverage/"] },
    ...{ hereUnder: 0, alwaysHereUnder: 1500, maxSend: 2_500_000 },
  });
  expect((await routeOf("", { carried: '[route]\ncommands = ["tsc"]\n' })).route?.commands).toEqual(["tsc"]);
});

test("a mistake in it is named with its file", async () => {
  for (const [lines, want] of [
    ["[route]\nhere_under = -1\n", "here_under should be a number from 0"],
    ['[route]\nhere_under = "20 s"\n', "here_under should be a number"],
    ["[route]\nalways_here_under = -1\n", "always_here_under should be a number from 0"],
    ['[route]\ncommand = ["x"]\n', '"command" isn\'t a setting'],
    ['[route]\nneeds = ["../other"]\n', "../other"],
    ['[route]\nbrings = ["/etc"]\n', "/etc"],
  ] as const) {
    const e = await routeOf(lines).catch((e) => e);
    expect(e.message).toContain(want);
    expect(e.message).toContain("app.toml");
  }
});

test("a project is the same from a subfolder and through a link", async () => {
  const lines = '[route]\ncommands = ["tsc"]\n';
  const sub = await routeOf(lines, { from: (dir) => path.join(dir, "sub") });
  expect([sub.root, sub.route?.commands]).toEqual([sub.dir, ["tsc"]]);
  const linked = await routeOf(lines, {
    async from(dir) {
      const link = path.join(await tempDir(), "link");
      await symlink(dir, link);
      return link;
    },
  });
  expect([linked.root, linked.route?.commands]).toEqual([linked.dir, ["tsc"]]);
});

test("a repo's own file can say what is heavy, but not have ignored files sent", async () => {
  await expect(routeOf("", { carried: '[route]\nneeds = [".env"]\n' })).rejects.toThrow("needs, which sends files");
});

test("whether output is kept: yes, unless it says no, and anything else is refused with its name", async () => {
  const settings = async (toml?: string) =>
    readSettings(await tempDir(toml === undefined ? {} : { "config.toml": toml }));
  expect(await settings()).toEqual({ keepOutput: true });
  expect(await settings('[accounts.a]\nhost = "x"\n')).toEqual({ keepOutput: true });
  expect(await settings("keep_output = false\n[accounts.a]\nhost = 'x'\n")).toEqual({ keepOutput: false });
  expect(settings('keep_output = "no"\n')).rejects.toThrow(/config\.toml: keep_output should be true or false/);
});

test("a minute of waiting counts as 20 cents unless it says otherwise, and a mistake there is nobody else's concern", async () => {
  const folder = (toml: string) => tempDir({ "config.toml": toml });
  expect(await readWaitingCosts(await tempDir())).toBe(0.2);
  expect(await readWaitingCosts(await folder('[accounts.a]\nhost = "x"\n'))).toBe(0.2);
  expect(await readWaitingCosts(await folder("waiting_costs = 0.05\n"))).toBe(0.05);
  expect(await readWaitingCosts(await folder("waiting_costs = 0\n"))).toBe(0);
  for (const bad of ['"much"', "-1", "11", "nan", "0,20", ".2", "20 cents"]) {
    const dir = await folder(`waiting_costs = ${bad}\n[accounts.a]\nhost = "x"\n`);
    await expect(readWaitingCosts(dir)).rejects.toThrow(/config\.toml: waiting_costs should be dollars, from 0 to 10/);
    expect(await readSettings(dir)).toEqual({ keepOutput: true });
    expect((await readAccounts(dir)).map((a) => a.name)).toEqual(["a"]);
  }
});

test("waiting_costs at the end of the file, in an account's table, stops nothing and is said to be in the wrong place", async () => {
  const cloud = '[accounts.a]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\n';
  for (const table of [cloud, '[accounts.a]\nhost = "x"\n']) {
    const dir = await tempDir({ "config.toml": `${table}waiting_costs = 0.05\n` });
    expect((await readAccounts(dir)).map((a) => a.name)).toEqual(["a"]);
    await expect(readWaitingCosts(dir)).rejects.toThrow("waiting_costs belongs above [accounts]");
  }
  // Any other mistake is still said, and by its own name.
  const odd = await tempDir({ "config.toml": `${cloud}idle_minuets = 5\n` });
  await expect(readAccounts(odd)).rejects.toThrow('"idle_minuets" isn\'t a setting');
  const broken = await tempDir({ "config.toml": "waiting_costs = 0,20\n[accounts.a\n" });
  await expect(readSettings(broken)).rejects.toThrow("config.toml");
});

test("every account that lists the owner may have a project, in the order they are written", async () => {
  const dir = await tempDir({
    "config.toml": `[accounts.desk]\nhost = "desk"\nowners = ["acme"]\nmemory = 32\ncpus = 12\n
[accounts.other]\nhost = "other"\nowners = ["somebody"]\n
[accounts.cloud]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["Acme"]\n`,
  });
  const repo = await tempRepo({ "a.txt": "a\n" });
  sh(repo, "git", "remote", "add", "origin", "git@github.com:acme/app.git");
  const p = await resolveProject(repo, dir);
  expect([p.account, ...p.others].map((a) => a.name)).toEqual(["desk", "cloud"]);
  expect(p.account).toMatchObject({ host: "desk", memory: 32, cpus: 12 });

  // One that a person allowed by name goes there and nowhere else.
  await addAllowed(dir, { repo: "github.com/acme/app", account: "cloud" });
  const allowed = await resolveProject(repo, dir);
  expect([allowed.account, ...allowed.others].map((a) => a.name)).toEqual(["cloud"]);
});

test("a folder sent along narrows down where both may go", async () => {
  const [one, both] = [await tempDir({ a: "a" }), await tempDir({ b: "b" })];
  const dir = await tempDir({
    "config.toml": `[accounts.desk]\nhost = "desk"\nfolders = ["${both}"]\n
[accounts.cloud]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nfolders = ["${both}", "${one}"]\n`,
  });
  const p = await resolveProject(both, dir);
  const all = [p.account, ...p.others];
  expect(all.map((a) => a.name)).toEqual(["desk", "cloud"]);
  expect((await allowedOn(all, one, dir)).accounts.map((a) => a.name)).toEqual(["cloud"]);
  await expect(allowedOn([p.account], one, dir)).rejects.toThrow("[accounts.cloud], not on [accounts.desk]");
});

test("a machine of one's own has a name that can't be an option of ssh, and limits that make sense", async () => {
  const config = (more: string) => tempDir({ "config.toml": `[accounts.desk]\n${more}\nowners = ["acme"]\n` });
  for (const [more, said] of [
    ['host = "-oProxyCommand=id"', "isn't a valid machine name"],
    ['host = "desk; id"', "isn't a valid machine name"],
    ['host = "desk"\nmemory = 0.2', "memory should be a number from 1"],
    ['host = "desk"\ncpus = 2.5', "cpus should be a whole number"],
    ['host = "desk"\nregion = "blr1"', '"region" isn\'t a setting'],
  ] as const)
    await expect(readAccounts(await config(more))).rejects.toThrow(said);
});

test("a machine of one's own is written above the first cloud, whatever is written around that", async () => {
  const desk = { name: "desk", host: "desk", owners: ["acme"], folders: [], memory: 8 };
  const cloud = {
    cloud: "digitalocean" as const,
    name: "work",
    owners: ["acme"],
    folders: [],
    region: "blr1",
    size: "c-16",
    monthlyLimit: 50,
    idleMinutes: 10,
    maxRunHours: 6,
  };
  // As heatpipe init writes it: a line at the top of the file, a blank one, the account.
  const own = await tempDir();
  await addAccount(own, cloud);
  const wrote = await Bun.file(`${own}/config.toml`).text();
  const example = await Bun.file(new URL("../examples/config.toml", import.meta.url)).text();
  const block = '[accounts.work]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n';
  const files = {
    "by init": wrote,
    "the example": example.replaceAll("accounts.desk", "accounts.box"),
    "a comment of its own": `# top\n\n# mine\n# also mine\n${block}`,
    "nothing above it": block,
    "a comment far above": `# top\nkeep_output = true\n${block}`,
    "Windows' line ends": `# top\r\n\r\n# mine\r\n${block.replaceAll("\n", "\r\n")}`,
  };
  for (const [what, before] of Object.entries(files)) {
    const dir = await tempDir({ "config.toml": before });
    const names = (await readAccounts(dir)).map((a) => a.name);
    await addOwnAccount(dir, desk);
    const text = await Bun.file(`${dir}/config.toml`).text();
    const now = await readAccounts(dir);
    expect([what, now.map((a) => a.name)]).toEqual([what, names.flatMap((n) => (n === "work" ? ["desk", n] : [n]))]);
    expect([what, now.find((a) => a.name === "desk")]).toEqual([what, desk]);
    // Nothing that was there has changed, and what is said right above an account still is.
    const at = text.indexOf("[accounts.desk]");
    const added = text.slice(at, text.indexOf("\n\n", at) + 2);
    expect([what, text.replace(added, "")]).toEqual([what, before]);
  }
  expect(await Bun.file(`${own}/config.toml`).text()).toBe(wrote);
});

test("one that can't be written above the cloud, or not at all, is refused before anything is made", async () => {
  const desk = { name: "desk", host: "desk", owners: ["acme"], folders: [] };
  const rest = 'cloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n';
  const order = async (dir: string) => (await readAccounts(dir)).map((a) => a.name);
  for (const head of [
    "[ accounts.work ]",
    "  [accounts.work]",
    "[accounts.'work']",
    '[accounts."work"]',
    "[accounts . work]",
  ]) {
    const dir = await tempDir({ "config.toml": `${head}\n${rest}` });
    await addOwnAccount(dir, desk);
    expect([head, await order(dir)]).toEqual([head, ["desk", "work"]]);
  }
  // A way to write it that nobody foresaw: then a person does it, and is told what.
  const odd = await tempDir({
    "config.toml": '[accounts]\nwork = { cloud = "digitalocean", region = "blr1", size = "c-16", owners = ["acme"] }\n',
  });
  await expect(withOwnAccount(odd, desk)).rejects.toThrow('yourself, above the account "work"');
  // What every other command puts up with, this does too.
  const loose = await tempDir({ "config.toml": `waiting_costs = 0,20\n\n[accounts.work]\n${rest}` });
  await addOwnAccount(loose, desk);
  expect(await order(loose)).toEqual(["desk", "work"]);
  const locked = await tempDir({ "config.toml": `[accounts.work]\n${rest}` });
  await chmod(path.join(locked, "config.toml"), 0o400);
  await expect(withOwnAccount(locked, desk)).rejects.toThrow(/EACCES|permission/i);
});

test("the last word about an allowed project counts, and is the only one", async () => {
  const dir = await tempDir();
  await addAllowed(dir, { repo: "github.com/acme/app", account: "one" });
  await addAllowed(dir, { repo: "github.com/acme/other", account: "one" });
  await addAllowed(dir, { folder: "/x", account: "one" });
  await addAllowed(dir, { repo: "github.com/acme/app", account: "two" });
  await addAllowed(dir, { folder: "/x", account: "two" });
  expect(await readAllowed(dir)).toEqual([
    { repo: "github.com/acme/other", account: "one" },
    { repo: "github.com/acme/app", account: "two" },
    { folder: "/x", account: "two" },
  ]);
});

test("an account at Oracle: what init writes is read back the same, and a size or disk that can't be is named", async () => {
  const dir = await tempDir();
  const mine: CloudAccount = {
    ...{
      name: "mine",
      owners: ["me"],
      folders: [],
      cloud: "oracle",
      region: "ap-mumbai-1",
      size: "e5-16-32",
      disk: 50,
    },
    ...{ monthlyLimit: 20, idleMinutes: 10, maxRunHours: 6 },
  };
  await addAccount(dir, mine);
  expect(await readAccounts(dir)).toEqual([{ ...mine, ...moreOf(mine) }]);
  const text = await Bun.file(`${dir}/config.toml`).text();
  expect(text).toContain('cloud = "oracle"');
  const wrong: [string, string, string][] = [
    ['size = "e5-16-32"', 'size = "c-16"', "e5-16-32"],
    ['size = "e5-16-32"', 'size = "e5-15-32"', "e5-16-32"],
    [/^disk = .*$/m.exec(text)![0], "disk = 40", "disk"],
    ['cloud = "oracle"', 'cloud = "digitalocean"', "disk"],
    ['cloud = "oracle"', 'cloud = "aws"', '"digitalocean" and "oracle"'],
  ];
  for (const [now, then, says] of wrong) {
    const other = await tempDir({ "config.toml": text.replace(now, then) });
    await expect(readAccounts(other)).rejects.toThrow(says);
  }
  const without = await tempDir({ "config.toml": text.replace(/^disk = .*\n/m, "") });
  expect((await readAccounts(without))[0]).not.toHaveProperty("disk");
});

test("all projects are listed as they are written down, with where they may go and what is wrong with one", async () => {
  const folder = path.join(scratch, "films");
  const carried = await tempDir({ "heatpipe.toml": '[route]\ncommands = ["go test"]\n' });
  const asks = await tempDir({ "heatpipe.toml": 'env = ["SECRET"]\n' });
  const dir = await tempDir({
    "config.toml": `
[accounts.desk]
host = "desk"
owners = ["acme"]
[accounts.work]
host = "work"
owners = ["Acme"]
folders = ["${scratch}"]
`,
    "projects/shop.toml": 'repo = "git@github.com:Acme/shop.git"\n[tools]\nnode = "22"\nscript = "shop.sh"\n',
    "projects/shop.sh": "echo hello\n",
    "projects/films.toml": `name = "my films"\nfolder = "${folder}"\n`,
    "projects/other.toml": 'repo = "github.com/stranger/other"\n',
    "projects/broken.toml": 'repo = "github.com/acme/broken"\nexcluded = []\n',
    "projects/torn.toml": "repo = \n",
    "projects/nothing.toml": "exclude = []\n",
    "projects/notes.txt": "not one",
  });
  const known = new Map([
    ["tool-11111111", [{ root: carried, origin: "github.com/acme/tool" }]],
    ["asks-22222222", [{ root: asks, origin: "github.com/acme/asks" }]],
    ["gone-33333333", [{ root: "/no/such/folder", origin: "github.com/acme/gone" }]],
    ["plain-44444444", [{ root: await tempDir(), origin: "github.com/acme/plain" }]],
  ]);
  const all = await listProjects(dir, known);
  const of = (name: string) => all.find((p) => p.name === name)!;
  // The folder's own file comes last. What has none isn't there.
  expect(all.map((p) => p.name)).toEqual(["broken", "my-films", "nothing", "other", "shop", "torn", "asks", "tool"]);
  // The key is the one that the record has.
  const repo = await repoOf("https://github.com/acme/shop");
  expect(of("shop").key).toBe((await resolveProject(repo, configDir)).key);
  expect(of("shop")).toMatchObject({ accounts: ["desk", "work"], script: "shop.sh", mistake: null });
  expect(of("shop").project!.tools!.versions).toEqual({ node: "22" });
  expect(of("shop").place).toEqual({ root: "", origin: "github.com/acme/shop" });
  expect(of("my-films")).toMatchObject({ accounts: ["work"], place: { root: folder, origin: null } });
  expect(of("other")).toMatchObject({ accounts: [], mistake: null });
  expect(of("tool")).toMatchObject({ accounts: ["desk", "work"], file: path.join(carried, "heatpipe.toml") });
  expect(of("tool").project!.route!.commands).toEqual(["go test"]);
  // One that can't be read doesn't hide the others, and says why without its folder, which is shown anyway.
  expect(of("broken").mistake).toMatch(/^"excluded" isn't a setting/);
  expect(of("torn").mistake).toBeString();
  expect(of("nothing").mistake).toContain("neither a repo nor a folder");
  expect(of("asks").mistake).toContain("env");
  expect(JSON.stringify(all)).not.toContain("not one");
});

test("the list of projects survives a config.toml that can't be read, and none at all", async () => {
  const files = { "projects/shop.toml": 'repo = "github.com/acme/shop"\n' };
  const got = await listProjects(await tempDir({ ...files, "config.toml": "[accounts" }));
  expect(got).toMatchObject([{ name: "shop", accounts: [], mistake: null }]);
  expect(await listProjects(await tempDir())).toEqual([]);
});

test("a file that nothing uses isn't shown as if it were, and a worktree that is gone hides nothing", async () => {
  const carried = await tempDir({ "heatpipe.toml": "" });
  const place = (root: string, name: string) => ({ root, origin: `github.com/acme/${name}` });
  const dir = await tempDir({
    "config.toml": '[accounts.work]\nhost = "work"\nowners = ["acme"]\n',
    "projects/backend.toml": 'repo = "github.com/acme/api"\n',
    "projects/one.toml": 'repo = "github.com/acme/shop"\nname = "first"\n',
    "projects/two.toml": 'repo = "https://github.com/Acme/Shop.git"\nname = "second"\n',
  });
  const known = new Map([
    ["api-11111111", [place(carried, "api")]], // (your own file counts alone, whatever it is called)
    ["tool-22222222", [place("/gone/worktree", "tool"), place(carried, "tool")]],
  ]);
  const all = await listProjects(dir, known);
  expect(all.map((p) => p.name)).toEqual(["backend", "first", "second", "tool"]);
  expect(all.at(-1)!.file).toBe(path.join(carried, "heatpipe.toml"));
  // Of the two for the shop it says which one counts, and that is the one that runs go by.
  const used = (await resolveProject(await repoOf("git@github.com:acme/shop.git"), dir)).project.name;
  const [mine, other] = [all.find((p) => p.name === used)!, all.find((p) => p.name === (used === "first" ? "second" : "first"))!]; // biome-ignore format: a line
  expect(mine.mistake).toBeNull();
  expect(other.mistake).toBe(`nothing uses this file, because ${path.basename(mine.file)} is for the same repo`);
});

test("the accounts of a project end at the first cloud, which always has a machine", async () => {
  const cloud = (name: string) =>
    `[accounts.${name}]\ncloud = "digitalocean"\nregion = "r"\nsize = "s"\nowners = ["acme"]\n`;
  const own = (name: string) => `[accounts.${name}]\nhost = "${name}"\nowners = ["acme"]\n`;
  const see = async (...accounts: string[]) =>
    (await listProjects(await tempDir({ "config.toml": accounts.join(""), "projects/a.toml": 'repo = "github.com/acme/a"\n' })))[0]!.accounts; // biome-ignore format: a line
  expect(await see(own("desk"), own("attic"), cloud("work"), cloud("play"), own("late"))).toEqual(["desk", "attic", "work"]); // biome-ignore format: a line
  expect(await see(own("desk"), own("attic"))).toEqual(["desk", "attic"]);
});
