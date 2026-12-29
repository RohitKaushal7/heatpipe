import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  addAccount,
  addAllowed,
  changeSize,
  NoAccountError,
  readAccounts,
  readAllowed,
  resolveProject,
} from "../src/laptop/config.ts";
import { type FakeCloud, fakeCloud } from "./cloud/fake.ts";
import { executable, sh, tempDir, tempRepo, write } from "./fixtures.ts";
import { terminal } from "./terminal.ts";

const fakes: FakeCloud[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});
async function start(
  config = '[accounts.work]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n',
) {
  const fake = fakeCloud();
  fakes.push(fake);
  const [configDir, state] = await Promise.all([tempDir({ "config.toml": config }), tempDir()]);
  await mkdir(path.join(state, "tokens"), { mode: 0o700 });
  await writeFile(path.join(state, "tokens", "work"), fake.token, { mode: 0o600 });
  const env = {
    ...{ ...process.env, HEATPIPE_CONFIG: configDir, HEATPIPE_STATE: state, HEATPIPE_KEYCHAIN: "off" },
    ...{ HEATPIPE_SOCKETS: path.join(await tempDir(), "s"), HEATPIPE_DO_API: fake.url },
  };
  return { fake, configDir, env };
}
async function repo(origin: string) {
  const dir = await tempRepo({ "a.txt": "a\n" });
  sh(dir, "git", "remote", "add", "origin", `git@github.com:${origin}.git`);
  return dir;
}

test("a person allows one repo by typing its name: that one runs there, another of the same owner doesn't", async () => {
  const s = await start();
  const [tool, other] = [await repo("Someone/tool"), await repo("someone/other")];
  await expect(resolveProject(tool, s.configDir)).rejects.toThrow("heatpipe allow");
  const t = terminal(s.env, tool, ["allow"]);
  await t.until("Type someone/tool");
  expect(t.seen()).toContain('the DigitalOcean team "Acme"'); // (who can read it then)
  t.type("someone/tool\r");
  expect((await t.end()).code).toBe(0);
  expect((await resolveProject(tool, s.configDir)).account.name).toBe("work");
  await expect(resolveProject(other, s.configDir)).rejects.toThrow(NoAccountError);
  expect(await readAllowed(s.configDir)).toEqual([{ repo: "github.com/someone/tool", account: "work" }]);
});

test("a project that runs elsewhere can be given to one account alone, by its name", async () => {
  const s = await start(
    '[accounts.desk]\nhost = "desk"\nowners = ["somebody"]\n\n[accounts.work]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n',
  );
  const dir = await repo("acme/tool");
  const names = async () => {
    const p = await resolveProject(dir, s.configDir);
    return [p.account, ...p.others].map((a) => a.name);
  };
  const already = terminal(s.env, dir, ["allow", "work"]);
  await already.until('already runs in the account "work"');
  expect((await already.end()).code).toBe(0);
  expect(await names()).toEqual(["work"]);
  const t = terminal(s.env, dir, ["allow", "desk"]);
  await t.until("and nowhere else");
  await t.answer("Type acme/tool", "acme/tool");
  expect((await t.end()).code).toBe(0);
  expect(await names()).toEqual(["desk"]);
  const back = terminal(s.env, dir, ["allow", "work"]);
  await back.answer("Type acme/tool", "acme/tool");
  expect((await back.end()).code).toBe(0);
  expect(await names()).toEqual(["work"]);
});

test("what is asked for in secret isn't shown, however soon it is typed", async () => {
  const s = await start("");
  const dir = await repo("acme/tool");
  // A slow stty, so that whoever turns the echo off after asking is caught.
  const bin = await tempDir({
    stty: `#!/bin/sh\ncase "$*" in -echo) sleep 0.5;; esac\nexec ${Bun.which("stty")} "$@"\n`,
  });
  await executable(`${bin}/stty`);
  const t = terminal({ ...s.env, PATH: `${bin}:${process.env.PATH}` }, dir, ["init"]);
  await t.answer("1, 2 or 3?", "1");
  await t.answer("Token (hidden while you type):", "a-secret-that-nobody-sees");
  await t.until("no longer accepts");
  expect(t.seen()).not.toContain("nobody-sees");
  t.type("\x03");
  expect(await t.end()).toEqual({ code: 130, sameTerminal: true });
});

test("another name, or an agent without a terminal, changes nothing", async () => {
  const s = await start();
  const dir = await repo("someone/tool");
  const t = terminal(s.env, dir, ["allow"]);
  await t.answer("Type someone/tool", "y");
  expect((await t.end()).code).toBe(1);
  const cli = path.resolve(import.meta.dir, "../src/cli.ts");
  const r = Bun.spawnSync([process.execPath, cli, "allow"], {
    cwd: dir,
    env: s.env,
    stdin: Buffer.from("someone/tool\n"),
  });
  expect([r.exitCode, r.stderr.toString()]).toEqual([125, expect.stringContaining("Only a person")]);
  expect(await readAllowed(s.configDir)).toEqual([]);
});

test("a folder without a repo is allowed by itself, and not what lies in it as a repo", async () => {
  const s = await start();
  const dir = await tempDir({ "a.txt": "a" });
  const t = terminal(s.env, dir, ["allow", "work"]);
  await t.answer("Type ", path.basename(dir));
  expect((await t.end()).code).toBe(0);
  expect((await resolveProject(dir, s.configDir)).account.name).toBe("work");
  sh(dir, "git", "init", "-q");
  sh(dir, "git", "remote", "add", "origin", "git@github.com:someone/x.git");
  await expect(resolveProject(dir, s.configDir)).rejects.toThrow(NoAccountError);
});

test("what is allowed counts only for an account there is, and a file that was changed badly is said", async () => {
  const s = await start();
  const dir = await repo("someone/tool");
  await write(s.configDir, { "allowed.json": '[{"repo":"github.com/someone/tool","account":"gone"}]' });
  await expect(resolveProject(dir, s.configDir)).rejects.toThrow(NoAccountError);
  await write(s.configDir, { "allowed.json": '[{"repo":"github.com/someone/tool"' });
  await expect(resolveProject(dir, s.configDir)).rejects.toThrow("allowed.json");
});

test("an account is added at the end of the file, which stays as it was", async () => {
  const before = "# mine\n[accounts.old] # keep\nhost = 'h'";
  const dir = await tempDir({ "config.toml": before });
  const cloud = "digitalocean" as const;
  const a = { name: "acme", cloud, owners: ["acme"], folders: [], region: "blr1", size: "c-16" };
  await addAccount(dir, { ...a, monthlyLimit: 40, idleMinutes: 10, maxRunHours: 6 });
  const text = await Bun.file(`${dir}/config.toml`).text();
  expect(text).toStartWith(`${before}\n`);
  expect((await readAccounts(dir))[1]).toMatchObject({ ...a, cloud: "digitalocean", monthlyLimit: 40 });
  expect(await changeSize(dir, "acme", "c-16", "c-8")).toBe(true);
  expect(await Bun.file(`${dir}/config.toml`).text()).toBe(text.replace("c-16", "c-8"));
  expect(await changeSize(dir, "acme", "c-16", "c-4")).toBe(false); // (someone else changed it meanwhile)
  expect(await changeSize(dir, "old", "c-8", "c-4")).toBe(false);
});

test("an account that is added twice at the same time is there once, and the file can be read", async () => {
  const dir = await tempDir();
  const cloud = "digitalocean" as const;
  const a = { name: "acme", cloud, owners: ["acme"], folders: [], region: "blr1", size: "c-16" };
  const both = { ...a, monthlyLimit: 50, idleMinutes: 10, maxRunHours: 6 };
  const got = await Promise.allSettled([
    addAccount(dir, both),
    addAccount(dir, both),
    addAccount(dir, { ...both, name: "b" }),
  ]);
  expect(got.map((g) => g.status).sort()).toEqual(["fulfilled", "fulfilled", "rejected"]);
  expect((await readAccounts(dir)).map((x) => x.name).sort()).toEqual(["acme", "b"]);
  const repos = Array.from({ length: 6 }, (_, i) => ({ repo: `github.com/x/${i}`, account: "acme" }));
  await Promise.all(repos.map((r) => addAllowed(dir, r)));
  expect((await readAllowed(dir)).length).toBe(6);
});
