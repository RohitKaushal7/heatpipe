import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { addAllowed } from "../../src/laptop/config.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { write } from "../fixtures.ts";
import { closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";
import { docker } from "./images.ts";
import { closeLaptops, type Laptop, laptop, repo } from "./laptop.ts";
import { type Machine, startMachine } from "./machine.ts";
import { needed } from "./needs.ts";

// Two machines of one's own, of 4 GB and 4 CPUs each, and a cloud after them. A command goes to the first that has room.

let [a, b]: Machine[] = [];
let host: DropletHost;
beforeAll(async () => {
  a = await startMachine("spread-a"); // (not at once: both build the images first)
  [b, host] = await Promise.all([startMachine("spread-b"), dockerDroplets()]);
  for (const [m, name] of [
    [a, "a"],
    [b, "b"],
  ] as const) {
    await docker(
      "update",
      "--memory",
      "4g",
      "--memory-swap",
      "4g",
      "--cpuset-cpus",
      "0-3",
      m.name.replace("hand-", ""),
    );
    await m.sh(`echo ${name} > /etc/which`);
  }
}, 300_000);
afterEach(async () => {
  await Promise.all([closeLaptops(), closeCloudy()]);
});
afterAll(() => host?.removeAll());

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
/** The first line that `heatpipe why` says of this, in a shell that has read the hook. */
async function whyOf(l: Laptop, dir: string, typed: string): Promise<string> {
  const line = `. '${l.state}/share/hook.sh'; '${process.execPath}' '${CLI}' why -- ${typed}`;
  const env = l.env as Record<string, string>;
  const proc = Bun.spawn(["setsid", "--wait", "bash", "-c", line], { cwd: dir, env, stdin: "ignore", stdout: "pipe" });
  return (await new Response(proc.stdout).text()).split("\n")[0]!;
}
/** What waits for a minute waits for two seconds here. */
const TIMES = { here: 200, reach: 700, blip: 6000, getIn: 12_000, minute: 2000 };
const account = (name: string, m: Machine) =>
  `[accounts.${name}]\nhost = "${m.host}"\nssh_config = "${m.sshConfig}"\nowners = ["acme"]\nmemory = 4\ncpus = 4\n`;
const CLOUD = `[accounts.work]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n`;
const BOTH = () => account("desk", a!) + account("bigdesk", b!);
const BASE = (name: string, install: string) =>
  `repo = "github.com/acme/${name}"\n[base]\ninstall = "${install}"\npackages = ["node_modules"]\n`;

test("the first one is full: the next command goes to the second, and one after that back to the first", async () => {
  const [l, dir] = [await laptop({ config: BOTH(), times: TIMES }), await repo()];
  const which = async (name: string, gb: number, seconds: number) =>
    l.start(dir, await needed(l, dir, `echo ${name} $(cat /etc/which); sleep ${seconds}`, gb));
  // Nobody has been in touch with the second one so far, so the first command that needs it waits for that.
  const zero = await which("zero", 3, 20);
  await zero.until("zero a");
  await (await which("early", 3, 0)).until("early b");
  expect(zero.proc.exitCode).toBeNull();
  zero.proc.kill("SIGKILL");
  await zero.end();
  const one = await which("one", 3, 6);
  await one.until("one a");
  const two = await which("two", 3, 12);
  await two.until("two b");
  expect(two.said.err).toBe("");
  const small = await which("small", 0.9, 1);
  await small.until("small a"); // (the first with room for it, not the emptiest)
  const three = await which("three", 3, 1);
  await three.until("in line", "err");
  await three.until("three a");
  expect((await one.end()).code).toBe(0);
  expect(two.proc.exitCode).toBeNull();
}, 90_000);

test("the second one isn't ready for the project: the command waits, and goes there once it is", async () => {
  const [l, dir] = [await laptop({ config: BOTH(), times: TIMES }), await repo(undefined, "ready")];
  const install = "sleep 1; mkdir -p node_modules; cat /etc/which > node_modules/x";
  await write(l.configDir, { "projects/app.toml": BASE("ready", install) });
  const look = "cat node_modules/x /etc/which";
  expect((await l.heatpipe(dir, ["run", "--", "sh", "-c", look])).stdout).toBe("a\na\n");
  const one = await l.start(dir, await needed(l, dir, "echo one; sleep 25", 3));
  await one.until("one");
  const two = await l.start(dir, await needed(l, dir, `${look}; sleep 6`, 3));
  await two.until("waiting for room", "err");
  await two.until("b\nb\n");
  expect(one.proc.exitCode).toBeNull();
  // Prepared once, it is ready for all that come.
  one.proc.kill("SIGKILL");
  await two.end();
  const again = await l.start(dir, await needed(l, dir, "echo again; sleep 5", 3));
  await again.until("again");
  const third = await l.heatpipe(dir, ["run", "--", "sh", "-c", await needed(l, dir, `${look} `, 3)]);
  expect(third).toMatchObject({ code: 0, stdout: "b\nb\n", stderr: "" });
}, 120_000);

test("the second one can't be made ready: that is said once, and commands wait for the first", async () => {
  const [l, dir] = [await laptop({ config: BOTH(), times: TIMES }), await repo(undefined, "unfit")];
  const install = "mkdir -p node_modules; [ $(cat /etc/which) = a ] || { echo no such package; exit 3; }";
  await write(l.configDir, { "projects/app.toml": BASE("unfit", install) });
  expect((await l.heatpipe(dir, ["run", "--", "true"])).code).toBe(0);
  const one = await l.start(dir, await needed(l, dir, "echo one; sleep 12", 3));
  await one.until("one");
  const two = await l.start(dir, await needed(l, dir, "cat /etc/which", 3));
  await two.until("can't be used for this project", "err");
  const three = await l.start(dir, await needed(l, dir, "cat /etc/which; true", 3));
  const ends = [await two.end(), await three.end()];
  expect(ends.map((e) => [e.code, e.stdout])).toEqual([
    [0, "a\n"],
    [0, "a\n"],
  ]);
  expect(ends[0]!.stderr).toMatch(
    /heatpipe: test-machine can't be used for this project at the moment: .*no such package/s,
  );
  expect(ends[1]!.stderr).not.toContain("can't be used");
  // Nothing is wrong with the project: it has its packages where they could be installed.
  expect(l.db().broken()).toEqual([]);
}, 90_000);

test("both are full: a cloud machine that is up already gets the command at once, and none is started for a short wait", async () => {
  const s = await cloudy(host, { config: BOTH() + CLOUD, times: TIMES, saves: false });
  const { l, dir } = s;
  const full = async () => {
    const all = [];
    for (const name of ["one", "two"]) {
      const r = await l.start(dir, await needed(l, dir, `echo ${name}; sleep 40`, 3, { seconds: 20 }));
      await r.until(name);
      all.push(r);
    }
    return all;
  };
  const runs = await full();
  // About twenty seconds are ten minutes here, and the most anybody waits is five.
  const three = await l.start(dir, await needed(l, dir, "echo three $(cat /etc/which || echo cloud)", 3));
  await three.until("in line", "err");
  await three.until("because the wait would be", "err");
  await three.until("three cloud");
  expect(runs.map((r) => r.proc.exitCode)).toEqual([null, null]);
  expect(s.names().length).toBe(1);
  const four = await l.heatpipe(dir, [
    "run",
    "--",
    "sh",
    "-c",
    await needed(l, dir, "cat /etc/which || echo cloud", 3),
  ]);
  expect([four.code, four.stdout]).toEqual([0, "cloud\n"]);
  expect(four.stderr).not.toContain("waiting for room");
  expect(s.names().length).toBe(1);
}, 120_000);

test("when the wait is short, or a project may only run on one's own, no machine that costs money is started", async () => {
  const s = await cloudy(host, { config: BOTH() + CLOUD, times: TIMES, saves: false });
  const { l, dir } = s;
  const start = async (script: string, seconds: number) => l.start(dir, await needed(l, dir, script, 3, { seconds }));
  const runs = [await start("echo one; sleep 9", 9), await start("echo two; sleep 9", 9)];
  await Promise.all([runs[0]!.until("one"), runs[1]!.until("two")]);
  const three = await start("cat /etc/which", 1);
  await three.until("in line", "err");
  expect((await three.end()).stdout).toBe("a\n");
  expect(s.names()).toEqual([]);
  // The cloud refuses: that is said once, and the queue goes on.
  await Promise.all(runs.map((r) => r.end()));
  s.fake.next.refuse = { path: "POST /v2/droplets", status: 403, message: "not today" };
  const long = [await start("echo one; sleep 14", 60), await start("echo two; sleep 14", 60)];
  await Promise.all([long[0]!.until("one"), long[1]!.until("two")]);
  const waits = await start("cat /etc/which; true", 1);
  const end = await waits.end();
  expect([end.code, end.stdout.trim()]).toEqual([0, expect.stringMatching(/^[ab]$/)]);
  expect(end.stderr.match(/no machine could be started in "work"/g)?.length).toBe(1);
  expect(s.names()).toEqual([]);
}, 120_000);

test("a machine that is out of reach for a moment is no reason to start one that costs money", async () => {
  const times = { ...TIMES, minute: 6000, blip: 10_000 };
  const s = await cloudy(host, { config: account("desk", a!) + CLOUD, times, saves: false });
  const { l, dir } = s;
  // It takes 24 s, which are four minutes here: less than the five that are worth a machine.
  const one = await l.start(dir, await needed(l, dir, "echo one; sleep 24", 3, { seconds: 24 }));
  await one.until("one");
  const two = await l.start(dir, await needed(l, dir, "echo two", 3, { seconds: 1 }));
  await two.until("in line", "err");
  await Bun.sleep(8000); // (so it has waited for more than a minute)
  for (let i = 0; i < 3; i++) {
    l.cut();
    await Bun.sleep(1500);
  }
  const end = await two.end();
  expect([end.code, end.stdout, s.names()]).toEqual([0, "two\n", []]);
  expect(end.stderr).not.toContain("because");
  expect((await one.end()).code).toBe(0);
}, 90_000);

test("a project that was given to one of them by name waits for that one, whatever room the others have", async () => {
  const s = await cloudy(host, { config: BOTH() + CLOUD, times: TIMES, saves: false });
  const { l } = s;
  const dir = await repo(undefined, "only");
  await addAllowed(l.configDir, { repo: "github.com/acme/only", account: "desk" });
  const one = await l.start(dir, await needed(l, dir, "cat /etc/which; sleep 8", 3, { seconds: 90 }));
  await one.until("a\n");
  const two = await l.start(dir, await needed(l, dir, "cat /etc/which", 3));
  await two.until("in line", "err");
  expect((await two.end()).stdout).toBe("a\n");
  expect(
    await l
      .db()
      .past(0)
      .runs.some((r) => r.machine.startsWith("host:bigdesk")),
  ).toBe(false);
  expect(s.names()).toEqual([]);
}, 60_000);

test("heatpipe why doesn't name a machine that isn't ready for the project yet", async () => {
  const [l, dir] = [await laptop({ config: BOTH(), times: TIMES }), await repo({ "job.sh": "echo job\n" }, "later")];
  const base = BASE("later", "mkdir -p node_modules; [ $(cat /etc/which) = a ] || sleep 12");
  await write(l.configDir, { "projects/later.toml": `${base}[route]\ncommands = ["sh job.sh"]\n` });
  await l.heatpipe(dir, ["on"]);
  expect((await l.heatpipe(dir, ["run", "--", "true"])).code).toBe(0);
  await needed(l, dir, "x", 3, { seconds: 60, argv: ["sh", "job.sh"] });
  const one = await l.start(dir, await needed(l, dir, "echo one; sleep 30", 3, { seconds: 240 }));
  await one.until("one");
  const two = await l.start(dir, await needed(l, dir, "cat /etc/which", 3));
  await two.until("in line", "err"); // (so the second one is there by now, and is being made ready)
  await Bun.sleep(1500);
  expect(await whyOf(l, dir, "sh job.sh")).toMatch(/^on test-machine, after about \d min/);
  await two.until("b\n");
  expect(await whyOf(l, dir, "sh job.sh")).toContain('on the machine of "bigdesk"');
}, 90_000);

test("heatpipe why says which of them a command would go to, and what is with the ones before it", async () => {
  const [l, dir] = [await laptop({ config: BOTH(), times: TIMES }), await repo({ "job.sh": "echo job\n" }, "why")];
  const file = `repo = "github.com/acme/why"\n[route]\ncommands = ["sh job.sh"]\n`;
  await write(l.configDir, { "projects/why.toml": file });
  await l.heatpipe(dir, ["on"]);
  const why = async () => {
    const line = `. '${l.state}/share/hook.sh'; '${process.execPath}' '${CLI}' why -- sh job.sh`;
    const env = l.env as Record<string, string>;
    const proc = Bun.spawn(["setsid", "--wait", "bash", "-c", line], {
      cwd: dir,
      env,
      stdin: "ignore",
      stdout: "pipe",
    });
    return (await new Response(proc.stdout).text()).split("\n")[0];
  };
  await needed(l, dir, "x", 3, { seconds: 60, argv: ["sh", "job.sh"] });
  const fill = async (name: string) => {
    const r = await l.start(dir, await needed(l, dir, `echo ${name} $(cat /etc/which); sleep 30`, 3, { seconds: 240 }));
    await r.until(name);
    return r;
  };
  expect((await fill("one")).said.out).toBe("one a\n");
  expect(await why()).toMatch(/^on test-machine, after about \d min: 1 GB free, and it needs about 3 GB$/);
  expect((await fill("two")).said.out).toBe("two b\n");
  expect(await why()).toMatch(/^on test-machine, after about \d min: 1 GB free, and it needs about 3 GB$/);
  const [first] = l.db().openRuns();
  await l.heatpipe(dir, ["stop", first!.id]);
  await Bun.sleep(1000);
  expect(await why()).toBe('on the machine of "desk", which is up');
  await fill("three");
  l.db().openRuns().filter((r) => r.machine.startsWith("host:bigdesk")).map((r) => process.kill(r.pid)); // biome-ignore format: a line
  await Bun.sleep(1500);
  expect(await why()).toBe('on the machine of "bigdesk", which is up. "desk" would be tried first, but has no room');
}, 90_000);
