import { afterAll, expect, test } from "bun:test";
import path from "node:path";
import { tempDir, tempRepo } from "./fixtures.ts";
import { closeLaptops, laptop } from "./machine/laptop.ts";
import { inWindow } from "./window.ts";

// `heatpipe off` and `heatpipe on`, with the real program and no machine.

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");
afterAll(closeLaptops);
const OFF = "heatpipe: turned off, so nothing goes to a machine.";

test.concurrent("off: a command isn't sent, nor anything else that needs a machine, and no daemon is started", async () => {
  const l = await laptop({ config: "" });
  const cwd = await tempRepo({ "a.txt": "a" });
  const off = await l.heatpipe(cwd, ["off"]);
  expect(off).toEqual({
    ...{ code: 0, stdout: "" },
    stderr: "heatpipe: turned off. Commands run on your laptop until you turn it on again.\n",
  });
  const run = await l.heatpipe(cwd, ["run", "--", "touch", "ran"]);
  expect(run).toEqual({
    ...{ code: 125, stdout: "" },
    stderr: `${OFF} Run the command directly on your laptop, or turn heatpipe on with: heatpipe on\n`,
  });
  expect(await Bun.file(path.join(cwd, "ran")).exists()).toBe(false);
  expect(await l.heatpipe(cwd, ["base", "build"])).toEqual({
    ...{ code: 125, stdout: "" },
    stderr: `${OFF} Turn it on with: heatpipe on\n`,
  });
  expect(l.daemon()).toBeNull();
  // It is said where one looks, also by a program that is started later.
  expect((await l.heatpipe(cwd, ["status"])).stdout).toStartWith("heatpipe is off: commands run on your laptop.");
  // On again: what is wrong now is something else.
  expect((await l.heatpipe(cwd, ["on"])).stderr).toBe("heatpipe: turned on. heatpipe run works again.\n");
  const again = await l.heatpipe(cwd, ["run", "--", "true"]);
  expect([again.code, again.stderr.includes("turned off")]).toEqual([125, false]);
  expect((await l.heatpipe(cwd, ["status"])).stdout).not.toContain("heatpipe is off");
  // Once more, and the commands that go there by themselves are set up as well.
  const on = "heatpipe: on. Commands on a project's list go to the machine automatically.\n";
  expect((await l.heatpipe(cwd, ["on"])).stderr).toBe(on);
  await l.heatpipe(cwd, ["off"]);
  expect((await l.heatpipe(cwd, ["on"])).stderr).toBe(on.replace("on.", "turned on."));
  for (const args of [["on", "now"], ["off", "1h"], ["route", "off"]]) // biome-ignore format: a line
    expect([args, (await l.heatpipe(cwd, args)).code]).toEqual([args, 125]);
}, 30_000);

test.concurrent("turned off just after a command was caught: it runs on the laptop, and says nothing of it", async () => {
  const l = await laptop({
    config: '[accounts.work]\nhost = "nowhere.invalid"\nowners = ["acme"]\n',
  });
  const cwd = await tempRepo({ "a.txt": "a", "heatpipe.toml": '[route]\ncommands = ["sh"]\n' });
  Bun.spawnSync(["git", "remote", "add", "origin", "git@github.com:acme/app.git"], { cwd });
  await l.heatpipe(cwd, ["on"]);
  await l.heatpipe(cwd, ["off"]);
  const line = `. '${l.state}/share/hook.sh'; bun '${CLI}' caught sh -c 'echo here; exit 3'`;
  const proc = Bun.spawn(["bash", "-c", line], { cwd, env: l.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const got = { code: await proc.exited, stdout, stderr };
  expect(got).toEqual({ code: 3, stdout: "here\n", stderr: "" });
  expect(l.daemon()).toBeNull();
}, 30_000);

test.concurrent("t on the page turns it off and on", async () => {
  const l = await laptop({ config: "" });
  const t = inWindow(["bun", CLI, "status"], { cols: 100, rows: 30, env: l.env, cwd: await tempDir() });
  try {
    await t.until("t turn off");
    t.type("t");
    await t.until("Turned off. Commands run on your laptop until you turn it on again.");
    expect(await t.until("heatpipe is off")).toContain("commands run on the laptop");
    expect(await Bun.file(path.join(l.state, "share/off")).exists()).toBe(true);
    await t.until("t turn on", 10_000);
    t.type("t");
    await t.until("Turned on.");
    expect(await Bun.file(path.join(l.state, "share/off")).exists()).toBe(false);
    expect(t.screen()).not.toContain("heatpipe is off");
    t.type("q");
    expect(await t.ends()).toBe(0);
  } finally {
    t.proc.kill("SIGKILL");
  }
}, 30_000);
