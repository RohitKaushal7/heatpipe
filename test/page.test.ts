import { afterAll, expect, test } from "bun:test";
import path from "node:path";
import { statusText } from "../src/commands/status.ts";
import type { Status } from "../src/laptop/messages.ts";
import { identity } from "../src/laptop/process.ts";
import { tempDir } from "./fixtures.ts";
import { FLEETS, statusOf } from "./fleet.ts";
import { closeLaptops, laptop } from "./machine/laptop.ts";
import { inWindow } from "./window.ts";

// The page in a real terminal, with a daemon of its own and no machine.

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");
afterAll(closeLaptops);

const open: ReturnType<typeof inWindow>[] = [];
afterAll(() => {
  for (const t of open) t.proc.kill("SIGKILL");
});
/** `heatpipe status` in a window of this size. */
async function page(size: [cols: number, rows: number] = [100, 30], env: Record<string, string> = {}) {
  const l = await laptop({ config: "", env });
  const t = inWindow(["bun", CLI, "status"], { cols: size[0], rows: size[1], env: l.env, cwd: await tempDir() });
  open.push(t);
  return { l, t };
}
/** The alternate screen, the cursor and the mouse, as they were before. */
function isGivenBack(bytes: string): boolean {
  const last = (on: string, off: string) => bytes.lastIndexOf(off) > bytes.lastIndexOf(on);
  return last("\x1b[?1049h", "\x1b[?1049l") && last("\x1b[?25l", "\x1b[?25h") && last("\x1b[?1003h", "\x1b[?1003l");
}

test.concurrent("it opens, goes round its screens and leaves the terminal as it was", async () => {
  const { t } = await page();
  expect(await t.until("Machines")).toMatch(/^\n {4}Now {3}Machines {3}History/);
  expect(t.bytes()).toContain("\x1b[?1049h");
  t.type("2");
  await t.until(/ {7}▔{8}\n/);
  t.type("\t");
  await t.until(/ {18}▔{7}/);
  t.type("\t");
  await t.until("heatpipe init sets one up"); // (Config, without an account)
  t.type("\t");
  await t.until("Nothing has run yet");
  t.type("q");
  expect(await t.ends()).toBe(0);
  expect(isGivenBack(t.bytes())).toBe(true);
}, 20_000);

test.concurrent("a mistake in waiting_costs is said on Config, and goes when it is put right", async () => {
  const l = await laptop({ config: 'waiting_costs = "much"\n' });
  const t = inWindow(["bun", CLI, "status"], { cols: 123, rows: 38, env: l.env, cwd: await tempDir() });
  open.push(t);
  await t.until("Machines");
  t.type("4");
  expect(await t.until("waiting_costs should be")).toMatch(/Waiting +waiting_costs should be dollars, from 0 to 10/);
  await Bun.write(path.join(l.configDir, "config.toml"), "waiting_costs = 0.5\n");
  await t.until("50 cents a minute", 15_000);
  t.type("q");
  expect(await t.ends()).toBe(0);
}, 30_000);

test.concurrent("Ctrl-C and signals leave it as cleanly", async () => {
  const ways: [(t: ReturnType<typeof inWindow>) => void, number][] = [
    [(t) => t.type("\x03"), 130],
    [(t) => t.proc.kill("SIGTERM"), 143],
    [(t) => t.proc.kill("SIGINT"), 130],
  ];
  await Promise.all(
    ways.map(async ([leave, code]) => {
      const { t } = await page();
      await t.until("Machines");
      leave(t);
      expect(await t.ends()).toBe(code);
      expect(isGivenBack(t.bytes())).toBe(true);
    }),
  );
}, 20_000);

test.concurrent("when the terminal is closed the process is gone within a second, and says nothing", async () => {
  const dir = await tempDir();
  const l = await laptop({ config: "" });
  // (several at once: it is a matter of luck whether the hang-up or a read that fails is heard first)
  await Promise.all(
    Array.from({ length: 6 }, async (_, i) => {
      const log = path.join(dir, `said${i}`);
      const cmd = ["sh", "-c", `exec bun "$0" status 2>"$1"`, CLI, log];
      const t = inWindow(cmd, { cols: 100, rows: 30, env: l.env });
      open.push(t);
      await t.until("Machines");
      t.close();
      expect(await t.ends(1000)).not.toBe("still there");
      expect(await Bun.file(log).text()).toBe("");
    }),
  );
}, 20_000);

/** The line under the screens' names. (What came of the last question may cover the keys at the foot for a while.) */
const ON_MACHINES = /^ {10}▔{8} /m;
/** The page with made-up machines, and what was asked of them. */
async function made(way: string) {
  const file = path.join(await tempDir(), "done");
  const program = path.resolve(import.meta.dir, "page-program.ts");
  const t = inWindow(["bun", program, way, file], { cols: 123, rows: 38, env: process.env });
  open.push(t);
  const said = async () => ((await Bun.file(file).exists()) ? (await Bun.file(file).text()).trim().split("\n") : []);
  const until = async (line: string) => {
    for (let i = 0; i < 200 && !(await said()).some((l) => l.startsWith(line)); i++) await Bun.sleep(25);
    expect((await said()).join("\n")).toContain(line);
  };
  return { t, file, said, until };
}

test.concurrent("a y is for the question that was there: a late answer about a machine takes no other one's place", async () => {
  const { t, file, said, until } = await made("late");
  await t.until("3 runs on 1 machine");
  t.type("2");
  await t.until(ON_MACHINES);
  t.type("d");
  await t.until("Delete heatpipe-kvqmna?");
  t.type("y");
  await until("down heatpipe-kvqmna false");
  // While that goes on it is said, with the keys beside it.
  await t.until(/heatpipe-kvqmna is being deleted … .*q quit/);
  t.type("1");
  await t.until("Finished");
  t.type("j");
  await t.until("x stop it");
  t.type("x");
  await t.until('Stop "ffmpeg');
  // Only now does the daemon say that the machine is in use.
  await Bun.write(`${file}.go`, "");
  await until("answered");
  expect(t.screen()).toContain('Stop "ffmpeg');
  t.type("y");
  await until("stop ");
  // And with no question open, but the machine out of sight, it is said and not asked.
  t.type("2");
  await t.until(ON_MACHINES);
  t.type("dy1");
  await t.until(/heatpipe-kvqmna is in use\.(?!.*y deletes it)/);
  t.type("y");
  await Bun.sleep(200);
  expect((await said()).filter((l) => l.startsWith("down"))).toEqual(Array(2).fill("down heatpipe-kvqmna false"));
  t.type("q");
  expect(await t.ends()).toBe(0);
}, 30_000);

test.concurrent("once the page is left for a shell, Ctrl-C and signals end the process again", async () => {
  await Promise.all(
    (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(async (signal) => {
      const { t, until } = await made("stays");
      await t.until("3 runs on 1 machine");
      t.type("k");
      await t.until("s shell in its folder");
      t.type("s");
      await until("shell ");
      if (signal === "SIGINT") t.type("\x03");
      else t.proc.kill(signal);
      expect(await t.ends()).not.toBe("still there");
    }),
  );
}, 30_000);

test.concurrent("e on Config opens the file of what is chosen, and the page stays", async () => {
  const { t, until, said } = await made("acts");
  await t.until("3 runs on 1 machine");
  t.type("e");
  t.type("4");
  await t.until(/› work .*DigitalOcean, blr1/);
  expect(await said()).toEqual([]);
  t.type("e");
  await until("open /there/config.toml");
  await t.until("config.toml is opened.");
  t.type("j");
  await t.until("/there/projects/shop.toml");
  t.type("e");
  await until("open /there/projects/shop.toml");
  t.type("1");
  await t.until("3 runs on 1 machine");
  t.type("q");
  expect(await t.ends()).toBe(0);
}, 20_000);

test.concurrent("a daemon that can't start: the page says so, and where to look", async () => {
  const { t } = await made("mute");
  expect(await t.until("daemon.log")).toContain("! heatpipe's daemon didn't start. Its log is in");
  t.type("q");
  expect(await t.ends()).toBe(0);
}, 20_000);

test.concurrent("a record that can't be read is said where it can be seen", async () => {
  const { t } = await made("no-record");
  expect(await t.ends()).toBe(125);
  expect(t.bytes().slice(t.bytes().lastIndexOf("\x1b[?1049l") + 1)).toContain("the record can't be read");
  expect(t.screen()).toContain("the record can't be read");
}, 20_000);

test.concurrent("an error while drawing gives the terminal back and says what it was", async () => {
  const program = path.resolve(import.meta.dir, "page-program.ts");
  const l = await laptop({ config: "" });
  const t = inWindow(["bun", program, "breaks"], { cols: 100, rows: 30, env: l.env });
  open.push(t);
  expect(await t.ends()).toBe(125);
  expect(isGivenBack(t.bytes())).toBe(true);
  expect(t.bytes().slice(t.bytes().lastIndexOf("\x1b[?1049l"))).toContain("the ink has run out");
}, 20_000);

test.concurrent("a daemon that hangs is said to be asked again, and nothing looks like now until it answers", async () => {
  const { l, t } = await page();
  await t.until("Nothing has run yet");
  await t.until((s) => !s.includes("asking"));
  const pid = l.daemon()!;
  process.kill(pid, "SIGSTOP");
  await t.until("asking the daemon again", 9000);
  process.kill(pid, "SIGCONT");
  await t.until((s) => !s.includes("asking"));
  t.type("q");
  expect(await t.ends()).toBe(0);
}, 30_000);

test.concurrent("a daemon that is killed: another one is started and the page goes on", async () => {
  const { l, t } = await page();
  await t.until((s) => s.includes("Nothing has run yet") && !s.includes("asking"));
  const pid = l.daemon()!;
  process.kill(pid, "SIGKILL");
  for (let i = 0; i < 200 && (l.daemon() === pid || l.daemon() === null); i++) await Bun.sleep(25);
  expect(l.daemon()).not.toBe(pid);
  // What it is told from then on is seen.
  l.db().startRun({
    id: "def456",
    machine: "host:x:box",
    project: "app",
    command: "pnpm lint",
    pid: process.pid,
    pidStart: identity(process.pid)!,
    at: Date.now(),
  });
  await t.until("pnpm lint");
  t.type("q");
  expect(await t.ends()).toBe(0);
}, 30_000);

test.concurrent("a window made smaller says what it needs, and goes on when it is large enough again", async () => {
  const { t } = await page([100, 30]);
  await t.until("Machines");
  t.proc.terminal!.resize(60, 20);
  await t.until("80 by 24");
  t.proc.terminal!.resize(100, 30);
  await t.until("Machines");
  t.type("q");
  expect(await t.ends()).toBe(0);
}, 20_000);

test.concurrent("a run is stopped and a machine deleted after a y, and what came of it is said", async () => {
  const { t, said } = await made("acts");
  await t.until("3 runs on 1 machine");
  t.type("j");
  await t.until("x stop it");
  t.type("x");
  await t.until('Stop "ffmpeg');
  t.type("n");
  await t.until("x stop it");
  expect(await said()).toEqual([]);
  t.type("xy");
  await t.until("has been asked to stop");
  expect(await said()).toEqual(["stop f86a3b"]);
  t.type("\r");
  await t.until("output of f86a3b");
  t.type("2");
  await t.until(ON_MACHINES);
  t.type("d");
  await t.until("Delete heatpipe-kvqmna?");
  t.type("y");
  // It says that it is in use: asked once more, with what runs there.
  await t.until('heatpipe-kvqmna is in use. It runs "cargo build --release"');
  t.type("y");
  await t.until("heatpipe-kvqmna is deleted");
  expect((await said()).slice(1)).toEqual(["down heatpipe-kvqmna false", "down heatpipe-kvqmna true"]);
  t.type("\x03");
  expect(await t.ends()).toBe(130);
}, 30_000);

const NOW = 1_800_000_000_000;
test.concurrent("in a pipe, without colours, in a simple terminal and in a small window it prints the text", async () => {
  const l = await laptop({ config: "" });
  const db = l.db();
  db.startRun({
    id: "abc123",
    machine: "m",
    project: "app-0123abcd",
    command: "pnpm test",
    pid: 1,
    pidStart: "1",
    at: 1000,
  });
  db.endRun("abc123", { code: 2, at: 21_000 });
  const cwd = await tempDir();
  const piped = await l.heatpipe(cwd, ["status"]);
  const json = JSON.parse((await l.heatpipe(cwd, ["status", "--json"])).stdout) as Status;
  expect(piped).toEqual({ code: 0, stdout: statusText(json, Date.now()), stderr: "" });
  expect(piped.stdout).toBe(
    "no account is set up, or nothing has run yet\n\nlast\n  abc123  pnpm test  (app, 20 s, exit 2)\n",
  );
  const ways: [[number, number], Record<string, string>][] = [
    [[79, 24], {}],
    [[80, 23], {}],
    [[100, 30], { TERM: "dumb" }],
    [[100, 30], { NO_COLOR_: "1" }],
  ];
  for (const [[cols, rows], more] of ways) {
    const cmd = more.NO_COLOR_ ? ["env", "NO_COLOR=1", "bun", CLI, "status"] : ["bun", CLI, "status"];
    const t = inWindow(cmd, { cols, rows, env: { ...l.env, ...more }, cwd });
    open.push(t);
    expect(await t.ends(5000)).toBe(0);
    expect(t.bytes().replaceAll("\r\n", "\n")).toBe(piped.stdout);
  }
}, 30_000);

test.concurrent("the text keeps to one short line for each command, whatever was typed", () => {
  const command = `bash -c \nexport A=1; \x1b[31m${"pnpm test ".repeat(150)}`;
  const run = { ...{ id: "abc123", machine: "m", project: "app-0123abcd", command, pid: 1, pidStart: "1", at: NOW }, ...{ endedAt: null, code: null, cpuMs: null, ram: null, rule: null, key: null, because: null, reason: null, cpus: null } }; // biome-ignore format: a line
  const text = statusText(
    {
      ...{ accounts: [], hands: [], broken: [], waiting: [], kept: [{ id: "abc123", command, for: 1000 }] },
      ...{ running: [run], last: [{ ...run, endedAt: NOW + 1000, code: 0 }] },
    },
    NOW,
  );
  const its = text.split("\n").filter((l) => l.includes("abc123"));
  expect(its.length).toBe(3);
  for (const line of its) {
    expect(line).toContain("bash -c export A=1; pnpm test");
    expect(line.length).toBeLessThan(260);
  }
});

test.concurrent("the text says what it always did", () => {
  const account = { account: "work", spent: 2.5, limit: 50, strays: [], needsYou: ["look here"] };
  const machine = {
    name: "heatpipe-abcdef",
    size: "c-16",
    madeAt: NOW - 600_000,
    state: "up",
    why: "idle",
    goesAt: NOW + 300_000,
  };
  const s: Status = {
    accounts: [
      {
        ...account,
        machines: [machine],
        image: { madeAt: NOW - 3_600_000, bytes: 10.3e9 },
        watcher: { url: "", ok: true, message: null, askedAt: 0 },
      },
      { ...account, account: "play", needsYou: [], machines: [], image: null, watcher: null },
      { ...account, account: "sea", needsYou: [], machines: [], image: null, watcher: null, stopsItself: true },
      { account: "config.toml", error: "a mistake" },
    ],
    hands: [{ name: "host:mine:box", up: false, use: null }],
    broken: [{ project: "app-0123abcd", error: "no\nregistry" }],
    ...{ kept: [], running: [], last: [] },
  };
  expect(statusText(s, NOW)).toBe(`work: $2.50 of $50 this month
  heatpipe-abcdef  c-16, for 10 min, idle, goes in 5 min
  saved image: 10.3 GB, 1 h 0 min old
  watcher: on
  ! look here
play: $2.50 of $50 this month
  no machine
  no watcher: if the laptop goes to sleep, a machine may stay on until it wakes up (add one with heatpipe watcher on)
sea: $2.50 of $50 this month
  no machine
  no watcher needed: if the laptop goes to sleep, a machine there stops itself
config.toml: a mistake
mine:box: can't be reached
! the base of app can't be built, so heatpipe uses an older one or none: registry
`);
  // An extra machine is told from the first.
  const [work] = statusOf([FLEETS.full[0]!, { ...FLEETS.seven.at(-1)!, extra: true }], NOW).accounts;
  const two = statusText({ ...s, accounts: [work!], hands: [], broken: [] }, NOW);
  expect(two).toContain("heatpipe-kvqmna  c-16, for 14 min, in use");
  expect(two).toContain("heatpipe-mjgvcd  c-4, extra, for 11 min, idle, goes in 4 min");
  // What waits for room is there too, in its order.
  const full = statusText({ ...statusOf(FLEETS.full, NOW), accounts: [] }, NOW);
  expect(full).toContain(`
waiting for room
  pnpm test packages/reel  (shop, needs 13.0 GB, waits for CPUs, starts in about 1 min)
  cargo build --release  (engine, needs 9.2 GB, waits for memory, starts in about 4 min)
  bun run render.ts  (reel, needs 8.0 GB, waits for its turn)
`);
});
