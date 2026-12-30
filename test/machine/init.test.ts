import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, readdir, stat, symlink } from "node:fs/promises";
import path from "node:path";
import type { DropletHost } from "../cloud/fake.ts";
import { sh, tempDir, write } from "../fixtures.ts";
import { terminal, UP } from "../terminal.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";
import { repo } from "./laptop.ts";

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  await closeCloudy();
  await host?.removeAll();
});

/** A laptop on which nothing is set up yet, and a project with packages of its own. */
async function nothing(o: Parameters<typeof cloudy>[1] = {}) {
  const s = await cloudy(host, { config: "", token: "", saves: false, times: { here: 200 }, ...o });
  // Known by its lock file, but with an install that needs no network. (`npm` is a stand-in in the project's own folder.)
  const dir = await repo({ "package.json": '{"scripts":{"typecheck":"true"}}', "notes.txt": "a\n" }, "shop");
  return { ...s, dir };
}
/** Everything heatpipe wrote anywhere, by file. */
async function written(s: Cloudy): Promise<Map<string, string>> {
  const all = new Map<string, string>();
  for (const root of [s.l.configDir, s.l.state])
    for (const name of await readdir(root, { recursive: true })) {
      const file = path.join(root, name);
      if ((await stat(file).catch(() => null))?.isFile())
        all.set(file, Buffer.from(await Bun.file(file).bytes()).toString("latin1"));
    }
  return all;
}
const config = (s: Cloudy) => Bun.file(path.join(s.l.configDir, "config.toml")).text();
const init = (s: Cloudy, ...args: string[]) => terminal(s.l.env, s.dir, ["init", ...args]);
/** All answers of someone who agrees with everything, up to the first machine. */
async function agree(t: ReturnType<typeof terminal>, s: Cloudy, proof = "cat notes.txt") {
  await t.answer("Where should your commands run?", "");
  await t.answer("Let heatpipe into your DigitalOcean account", s.fake.token);
  await t.answer("Whose projects may run there?", "");
  await t.answer("How big should the machine be?", "");
  await t.answer("How much may it cost a month?", "", 30_000);
  await t.answer("Which command should run first", proof);
  await t.press("Add a watcher", "n");
}

test.concurrent("from nothing to a first command that ran there", async () => {
  const s = await nothing();
  const t = init(s);
  await agree(t, s);
  expect((await t.end()).code).toBe(0);
  const seen = t.text();
  const order = [
    "set up acme/shop",
    "acme, team Acme",
    "Machine   16 CPUs",
    "Project   acme/shop",
    "✓ machine",
    "●  $ cat notes.txt",
    "a\r\n",
    "It ran on the machine, with your files",
    "From now on: heatpipe run -- cat notes.txt",
  ];
  for (const [i, text] of order.entries())
    expect(seen.indexOf(text)).toBeGreaterThan(i === 0 ? 0 : seen.indexOf(order[i - 1]!));
  expect(Bun.TOML.parse(await config(s))).toMatchObject({
    accounts: { acme: { cloud: "digitalocean", owners: ["acme"], max_machines: 1 } },
  });
  expect(await Bun.file(`${s.l.configDir}/projects/shop.toml`).text()).toContain('repo = "github.com/acme/shop"');
  expect(s.names().length).toBe(1);

  // The token: only where it says, and never on the screen.
  expect(t.seen()).not.toContain(s.fake.token);
  const holding = [...(await written(s))].filter(([, text]) => text.includes(s.fake.token)).map(([file]) => file);
  expect(holding).toEqual([path.join(s.l.state, "tokens", "acme")]);
  expect((await stat(holding[0]!)).mode & 0o777).toBe(0o600);
  expect(seen).toContain("tokens/acme, which");
  expect([...s.fake.machines.values()][0]!.userData).not.toContain(s.fake.token);

  // Another project of the account's: only about itself, on the machine there is.
  const second = await repo({ "b.txt": "b\n" }, "site");
  const again = terminal(s.l.env, second, ["init"]);
  await again.answer("Which command should run first", "cat b.txt");
  expect((await again.end()).code).toBe(0);
  expect(again.text()).not.toMatch(/Let heatpipe into|How big|Whose/);
  expect(s.names().length).toBe(1);
}, 100_000);

test.concurrent("a token that can't delete is refused before anything is made or saved", async () => {
  const s = await nothing();
  s.fake.next.forbid = ["DELETE /v2/droplets"];
  const t = init(s);
  await t.answer("Where should your commands run?", "");
  await t.answer("Let heatpipe into your DigitalOcean account", s.fake.token);
  await t.until("missing some permissions: droplet:delete");
  t.type("nonsense-nonsense\r");
  await t.until("no longer accepts this token");
  t.type("\x03");
  expect(await t.end()).toEqual({ code: 130, sameTerminal: true });
  expect([await config(s), s.names(), [...(await written(s)).values()].some((x) => x.includes(s.fake.token))]).toEqual([
    "",
    [],
    false,
  ]);
}, 60_000);

test.concurrent("Ctrl-C while the first machine is made deletes it, and running it again goes on from there", async () => {
  const s = await nothing();
  const t = init(s);
  await agree(t, s);
  await t.until("Your first machine");
  for (let i = 0; i < 200 && s.names().length === 0; i++) await Bun.sleep(50);
  // (a machine that takes longer to come up than init looks for others that use it)
  await host.sh(s.names()[0]!, "systemctl stop ssh ssh.socket; (sleep 6; systemctl start ssh) >/dev/null 2>&1 &");
  t.type("\x03");
  expect((await t.end()).code).toBe(130);
  expect(t.text()).not.toContain("Another command is using the machine");
  for (let i = 0; i < 400 && s.names().length > 0; i++) await Bun.sleep(50);
  expect([
    s.names(),
    s.l
      .db()
      .machines()
      .filter((m) => m.state !== "maybe"),
  ]).toEqual([[], []]);
  const again = init(s);
  await again.answer("Which command should run first", "cat notes.txt");
  expect((await again.end()).code).toBe(0);
  expect(again.text()).not.toMatch(/Let heatpipe into|How big|Whose/);
  expect(again.text()).not.toContain("just wrote");
}, 100_000);

test.concurrent("a size the account can't have yet: the next smaller one is offered", async () => {
  const s = await nothing();
  s.fake.next.refuseSize = "c-16";
  const t = init(s);
  await agree(t, s);
  await t.answer("Continue with 8 CPUs", "", 30_000);
  expect(t.text()).toContain("ask DigitalOcean's support to raise the limit");
  expect((await t.end()).code).toBe(0);
  expect(await config(s)).toContain('size = "c-8"');
  expect([...s.fake.machines.values()].map((m) => m.size)).toEqual(["c-8"]);
}, 100_000);

test.concurrent("a token that isn't accepted any more: only that is asked for", async () => {
  const s = await nothing();
  await write(s.l.configDir, {
    "config.toml":
      '# mine\n[accounts.work]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n',
    "projects/shop.toml": 'repo = "github.com/acme/shop"\n',
  });
  await write(s.l.state, { "tokens/work": "dop_v1_old_and_revoked" });
  const before = await config(s);
  const t = init(s);
  await t.until("no longer accepts this token");
  await t.answer("Let heatpipe into your DigitalOcean account", s.fake.token);
  await t.answer("Which command should run first", "cat notes.txt");
  await t.press("Add a watcher", "n");
  expect((await t.end()).code).toBe(0);
  expect(t.text()).not.toMatch(/How big|Whose/);
  expect(await config(s)).toBe(before);
}, 100_000);

test.concurrent("a token for another team than the machine's is refused", async () => {
  const s = await nothing();
  const t = init(s);
  await agree(t, s);
  expect((await t.end()).code).toBe(0);
  const other = await cloudy(host);
  const again = terminal({ ...s.l.env, HEATPIPE_DO_API: other.fake.url }, s.dir, ["init"]);
  await again.until("no longer accepts this token"); // (the old one means nothing there)
  await again.answer("Let heatpipe into your DigitalOcean account", other.fake.token);
  await again.until("another team");
  again.type("\x03");
  await again.end();
}, 100_000);

test.concurrent("a token piped in, with the questions asked at the terminal", async () => {
  const s = await nothing();
  const t = terminal(s.l.env, s.dir, ["init", "--account", "mine", "--token-stdin"], {
    before: `echo ${s.fake.token} |`,
  });
  await t.answer("Whose projects may run there?", "");
  await t.press("How big should the machine be?", `${UP}${UP}\r`);
  await t.answer("How much may it cost a month?", "20", 30_000);
  await t.answer("Which command should run first", "cat notes.txt");
  await t.press("Add a watcher", "n");
  expect((await t.end()).code).toBe(0);
  expect(await config(s)).toMatch(/\[accounts\.mine\][\s\S]*size = "c-4"[\s\S]*monthly_limit = 20/);
}, 100_000);

test.concurrent("without a terminal it prepares the project, and says what a person has to do", async () => {
  const s = await nothing();
  const r = await s.l.heatpipe(s.dir, ["init"]);
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("Ask them to run heatpipe init in a terminal")]);
  const file = `${s.l.configDir}/projects/shop.toml`;
  const text = await Bun.file(file).text();
  await write(s.l.configDir, { "projects/shop.toml": `${text}# my own\n` });
  expect((await s.l.heatpipe(s.dir, ["init"])).stderr).toContain("already exists:");
  expect(await Bun.file(file).text()).toEndWith("# my own\n");
  expect([await config(s), s.names()]).toEqual(["", []]);
  // Another repo of the same name gets a file of its own.
  const other = await repo({ "a.txt": "a" }, "shop");
  sh(other, "git", "remote", "set-url", "origin", "git@github.com:else/shop.git");
  await s.l.heatpipe(other, ["init"]);
  expect((await readdir(`${s.l.configDir}/projects`)).sort()).toEqual(["else-shop.toml", "shop.toml"]);
  // And one that isn't a repo has it in the folder.
  const plain = await tempDir({ "a.txt": "a" });
  await s.l.heatpipe(plain, ["init"]);
  expect(await Bun.file(`${plain}/heatpipe.toml`).exists()).toBe(true);
}, 60_000);

test.concurrent("Ctrl-C leaves another project's run alone, which has come to use the same machine", async () => {
  const s = await nothing();
  const t = init(s);
  await agree(t, s, "sleep 4070");
  await t.until("$ sleep 4070", 60_000);
  const other = await s.l.start(await repo({ "b.txt": "b\n" }, "other"), "echo working; sleep 5; echo result");
  await other.until("working");
  t.type("\x03");
  expect((await t.end()).code).toBe(130);
  expect(t.text()).toContain("Another command is using the machine");
  expect(await other.end()).toMatchObject({ code: 0, stdout: "working\nresult\n" });
  expect(s.names().length).toBe(1);
}, 100_000);

test.concurrent("a link to nowhere among the projects' configurations doesn't stop it", async () => {
  const s = await nothing();
  await mkdir(`${s.l.configDir}/projects`, { recursive: true });
  await symlink("/nowhere/old.toml", `${s.l.configDir}/projects/old.toml`);
  expect((await s.l.heatpipe(s.dir, ["init"])).stderr).toContain("wrote");
}, 30_000);

test.concurrent("a project with heavy commands: they are shown, and on a yes they go there by themselves", async () => {
  const s = await nothing();
  await write(s.dir, { "heavy.ts": 'console.log(process.env.USER === "hp" ? "there" : "here")\n' });
  await write(s.l.configDir, {
    "projects/shop.toml": 'repo = "github.com/acme/shop"\n[route]\ncommands = ["bun heavy.ts", "tsc"]\n',
  });
  const home = await tempDir({ ".bashrc": "echo mine >/dev/null\n", ".claude/settings.json": "{}\n" });
  s.l.env.HEATPIPE_HOME = home;
  const t = init(s);
  await agree(t, s, "echo proof");
  await t.press("Send heavy commands to the machine automatically?", "y");
  await t.press("Turn it on for every new bash", "y");
  await t.press("Turn it on for Claude Code", "n");
  expect((await t.end()).code).toBe(0);
  expect(t.text()).toContain("they run on the machine: bun heavy.ts, tsc.");
  expect(await Bun.file(path.join(home, ".bashrc")).text()).toContain("hook.sh");
  expect(await Bun.file(path.join(home, ".claude/settings.json")).text()).toBe("{}\n");
  const typed = (script: string) =>
    sh(
      s.dir,
      "env",
      ...Object.entries(s.l.env).map(([k, v]) => `${k}=${v}`),
      "bash",
      "-c",
      `. ${home}/.bashrc; ${script} </dev/null`,
    );
  expect(typed("bun heavy.ts 2>/dev/null").trim()).toBe("there");
  expect(typed("HEATPIPE=off bun heavy.ts").trim()).toBe("here");

  // Asked again it only asks about what is missing.
  const again = await s.l.heatpipe(s.dir, ["on"]);
  expect(again.stderr).toContain("For Claude Code");
  expect(again.stderr).not.toContain(".bashrc");
}, 100_000);

test.concurrent("packages that can't be installed: it says why, with what, and where to change that", async () => {
  const s = await nothing();
  await write(s.l.configDir, {
    "projects/shop.toml": 'repo = "github.com/acme/shop"\n[base]\ninstall = "echo no such package; exit 7"\n',
  });
  const t = init(s);
  await agree(t, s);
  expect((await t.end()).code).toBe(125);
  const screen = await t.screen();
  expect(screen).toContain("●  the install failed (exit 7):\n    no such package\n");
  expect(screen).toContain("The packages are installed with: echo no such package; exit 7");
  expect(screen).toContain("press Ctrl+E at this project");
}, 100_000);
