import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, symlink } from "node:fs/promises";
import { totalmem } from "node:os";
import path from "node:path";
import { resolveProject } from "../../src/laptop/config.ts";
import { matchRule } from "../../src/laptop/heavy.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { sh as plain, tempDir, write } from "../fixtures.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets, UBUNTU_READY } from "./droplets.ts";

// Commands as an agent types them, in a shell that has read heatpipe's hook. `bun heavy.ts` is the heavy one: it says where it
// ran, and does what it is told.

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  await closeCloudy();
  await host?.removeAll();
});
const until = async (what: () => boolean | Promise<boolean>, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await what()) return true;
  return false;
};
const HEAVY = `import { $ } from "bun";
console.log(process.env.USER === "hp" ? "there" : "here");
if (process.env.SAY) console.log(process.env.SAY);
const script = process.argv[2] ?? "";
process.exit((await $\`sh -c \${script}\`.nothrow()).exitCode);
`;
async function start(o: Parameters<typeof cloudy>[1] & { route?: string; project?: string } = {}) {
  const { route = "always_here_under = 0", project = "", ...rest } = o; // (most of these are quick, and are to go)
  const s = await cloudy(host, { saves: false, times: { here: 300 }, ...rest });
  const scratch = await tempDir();
  const config = await Bun.file(path.join(s.l.configDir, "config.toml")).text();
  await write(s.l.configDir, {
    "config.toml": `${config}folders = ["${scratch}"]\n`,
    "projects/app.toml": `repo = "github.com/acme/app"\n${project}\n[route]\ncommands = ["bun heavy.ts"]\n${route}\n`,
  });
  await write(s.dir, { "heavy.ts": HEAVY, ".gitignore": "out/\n" });
  plain(s.dir, "git", "add", "-A");
  plain(s.dir, "git", "commit", "-qm", "heavy");
  expect((await s.l.heatpipe(s.dir, ["on"])).code).toBe(0);
  const { key } = await resolveProject(s.dir, s.l.configDir);
  return { ...s, scratch, key };
}
type Place = Awaited<ReturnType<typeof start>>;
/** A shell of an agent's: a new one for each call, with nothing to read. */
function type(s: Cloudy, script: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn(["setsid", "--wait", "bash", "-c", `. '${s.l.state}/share/hook.sh'; ${script}`], {
    ...{ cwd: s.dir, env: { ...s.l.env, ...env } as Record<string, string> },
    ...{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  });
  const all = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { proc, end: async () => all.then(([out, err, code]) => ({ out, err, code })) };
}
const go = (s: Cloudy, script: string, env?: Record<string, string>) => type(s, script, env).end();
const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
/** What `heatpipe why` says of a line that somebody types. */
const whyOf = async (s: Cloudy, line: string) => (await go(s, `'${process.execPath}' '${CLI}' why -- ${line}`)).out;
/** As if commands like it had taken so long. */
function took(s: Place, seconds: number) {
  const row = { command: "bun heavy.ts", rule: "bun heavy.ts", because: "short", reason: "a test says so" };
  for (let i = 0; i < 5; i++) {
    const at = Date.now() - 3_600_000 + i;
    s.l.db().ranHere({ ...row, project: s.key, key: `seed${i}`, at, endedAt: at + seconds * 1000, code: 0 });
  }
}
/** As if this very command had run on a machine three times, for so long and with this part of its memory. */
function ranThere(s: Place, script: string, seconds: number, part: number) {
  const { key } = matchRule(["bun", "heavy.ts", script], { commands: ["bun heavy.ts"], renders: [] })!;
  for (let i = 0; i < 3; i++) {
    const at = Date.now() - 3_000_000 + i;
    const id = `there${i}${crypto.randomUUID().slice(0, 5)}`;
    const run = { id, machine: "heatpipe-abcdef", project: s.key, command: "x", pid: 1, pidStart: "1", at };
    s.l.db().startRun({ ...run, rule: "bun heavy.ts", key, because: "ready", reason: "a test says so" });
    s.l.db().endRun(id, { code: 0, at: at + seconds * 1000, cpuMs: 100, ram: Math.round(part * totalmem()) });
  }
}
/** As if a machine had been saved: the next one starts from that. */
function pretendImage(s: Cloudy) {
  const image = { name: UBUNTU_READY, region: "blr1", bytes: 1e9, minDisk: 25 };
  s.fake.images.set(UBUNTU_READY, { ...image, id: 77, readyAt: 0 });
  s.l.db().addImage({
    ...{ ...image, account: "work", id: "77", state: "ready", madeAt: Date.now() },
    ...{ holds: { bases: {}, setup: {} } },
  });
}
const isUp = (s: Cloudy) => until(() => s.l.db().machines()[0]?.state === "up");
/** A place whose machine is up and has been used. */
async function warm(o?: Parameters<typeof start>[0]) {
  const s = await start(o);
  expect((await s.l.heatpipe(s.dir, ["run", "--", "true"])).code).toBe(0);
  return s;
}
const last = (s: Cloudy) => s.l.db().lastRuns(1)[0]!;

test.concurrent("on a full machine a long command waits beyond its patience for one to start, and a short one runs here", async () => {
  const s = await warm({ times: { here: 300, idle: 300_000 } });
  ranThere(s, "echo first; sleep 84", 90, 0.9);
  ranThere(s, "echo second", 60, 0.6);
  const first = type(s, "bun heavy.ts 'echo first; sleep 84'");
  expect(await until(() => s.l.db().openRuns().length === 1)).toBe(true);
  const start = performance.now();
  const second = go(s, "bun heavy.ts 'echo second'");
  await Bun.sleep(2000);
  // (the free part and the needed one are of the same memory, whatever this laptop has)
  expect(await whyOf(s, "bun heavy.ts 'echo second'")).toMatch(
    /^on the machine, after about \d min: [\d.]+ GB free, and it needs about [\d.]+ GB\nrule: /,
  );
  took(s, 3);
  expect(await whyOf(s, "bun heavy.ts 'echo third'")).toMatch(
    /^on your laptop: the machine has no room at the moment, and similar commands take about 3 s\nrule: /,
  );
  expect(await go(s, "bun heavy.ts 'echo third'")).toEqual({ out: "here\nthird\n", err: "", code: 0 });
  expect(performance.now() - start).toBeLessThan(10_000);
  const { out, err, code } = await second;
  expect([out, code]).toEqual(["there\nsecond\n", 0]);
  expect(err).toContain("heatpipe: waiting for room on the machine: needs about");
  expect(performance.now() - start).toBeGreaterThan(79_000); // (its patience is 75 s, and a little)
  expect((await first.end()).out).toBe("there\nfirst\n");
  await until(() => last(s).code !== null);
  expect(last(s)).toMatchObject({
    ...{ because: "waited", reason: expect.stringMatching(/^it waited 8\d s for room on the machine$/) },
  });
  expect(s.names().length).toBe(1);
}, 150_000);

test.concurrent("long commands that wait stay in the queue, also when the machine that is started for them lacks the project's packages", async () => {
  const s = await start({
    ...{ times: { here: 200, minute: 2000 }, more: "max_machines = 2\n" },
    project: `[base]\ninstall = "mkdir -p node_modules; sleep 3; touch node_modules/x"\npackages = ["node_modules"]\n`,
  });
  await write(s.dir, { ".gitignore": "out/\nnode_modules\n" });
  plain(s.dir, "git", "commit", "-qam", "ignored");
  plain(s.dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  expect((await s.l.heatpipe(s.dir, ["run", "--", "true"])).stderr).toContain("packages and caches are ready");
  ranThere(s, "echo first; sleep 45", 45, 0.7);
  const first = type(s, "bun heavy.ts 'echo first; sleep 45'");
  expect(await until(() => s.l.db().openRuns().length === 1)).toBe(true);
  const names = ["second", "third", "fourth"];
  for (const name of names) ranThere(s, `echo ${name}`, 30, 0.7);
  const ends = await Promise.all(names.map((name) => go(s, `bun heavy.ts 'echo ${name}'`)));
  expect(ends.map((e) => [e.code, e.out])).toEqual(names.map((name) => [0, `there\n${name}\n`]));
  expect(s.names().length).toBe(2);
  first.proc.kill("SIGKILL");
}, 120_000);

test.concurrent("a short command runs here while a machine starts, and the next one goes there", async () => {
  const s = await start();
  took(s, 3);
  expect(await go(s, "bun heavy.ts 'exit 3'")).toEqual({ out: "here\n", err: "", code: 3 });
  expect(last(s)).toMatchObject({ machine: "here", because: "short", rule: "bun heavy.ts", code: 3 });
  expect(s.l.db().projectPlaces().get(s.key)).toEqual([{ root: s.dir, origin: "github.com/acme/app" }]); // (for heatpipe status)
  expect(await isUp(s)).toBe(true);
  expect(await go(s, "bun heavy.ts 'echo x > out.txt'")).toEqual({ out: "there\n", err: "", code: 0 });
  await until(() => last(s).code !== null); // (the daemon notes it a moment after the command is back)
  expect(last(s)).toMatchObject({ because: "ready", reason: "a machine was ready", rule: "bun heavy.ts", code: 0 });
  expect(await Bun.file(path.join(s.dir, "out.txt")).text()).toBe("x\n");
  expect(s.names().length).toBe(1);
}, 60_000);

test.concurrent("a quick one stays here with a machine up, and starts none", async () => {
  const s = await start({ route: "" });
  const row = { project: s.key, command: "bun heavy.ts", rule: "bun heavy.ts", because: "short", reason: "r" };
  const { key } = matchRule(["bun", "heavy.ts"], { commands: ["bun heavy.ts"], renders: [] })!;
  s.l.db().ranHere({ ...row, key, at: Date.now(), endedAt: Date.now() + 2000, code: 0 });
  expect((await s.l.heatpipe(s.dir, ["run", "--", "true"])).code).toBe(0);
  expect(await go(s, "bun heavy.ts")).toEqual({ out: "here\n", err: "", code: 0 });
  expect(last(s)).toMatchObject({ machine: "here", because: "quick" });
  expect((await go(s, "bun heavy.ts 'echo another'")).out).toBe("there\nanother\n");

  const none = await start({ route: "" });
  none.l.db().ranHere({ ...row, project: none.key, key, at: Date.now(), endedAt: Date.now() + 2000, code: 0 });
  expect((await go(none, "bun heavy.ts")).out).toBe("here\n");
  await Bun.sleep(500);
  expect([none.names(), none.l.daemon()]).toEqual([[], null]);
}, 60_000);

test.concurrent("one that nobody has timed waits for a machine from an image, and not for one that takes minutes", async () => {
  const [quick, plain] = await Promise.all([start(), start()]);
  pretendImage(quick);
  const [a, b] = await Promise.all([go(quick, "bun heavy.ts"), go(plain, "bun heavy.ts")]);
  expect(a).toEqual({ out: "there\n", err: "heatpipe: starting a machine, which takes about a minute\n", code: 0 });
  expect(b).toEqual({
    out: "here\n",
    err: "heatpipe: no machine was ready in time, so this runs on your laptop\n",
    code: 0,
  });
  expect(last(plain)).toMatchObject({ machine: "here", because: "late" });
}, 60_000);

test.concurrent("five at once with no machine up: each decides for itself, one machine is made, and none is forgotten", async () => {
  const s = await start();
  took(s, 3);
  const all = await Promise.all([1, 2, 3, 4, 5].map((n) => go(s, `bun heavy.ts 'echo ${n}'`)));
  expect(all.map((r) => r.out)).toEqual([1, 2, 3, 4, 5].map((n) => `here\n${n}\n`));
  expect(
    s.l
      .db()
      .lastRuns(20)
      .filter((r) => r.because === "short" && r.command.includes("echo")).length,
  ).toBe(5);
  expect(await isUp(s)).toBe(true);
  expect(s.fake.calls.filter((c) => c === "POST /v2/droplets").length).toBe(1);
}, 60_000);

test.concurrent("no machine can be had: it runs here with its own exit code, and says why", async () => {
  const limit = await start({ more: "monthly_limit = 1\n" });
  const m = { name: "heatpipe-aaaaaa", account: "work", tag: "t", id: "1", address: null, hostKey: "", size: "c-16" };
  limit.l.db().addMachine({
    ...{ ...m, price: 1000, region: "blr1", madeAt: Date.now() - 300_000, state: "maybe", heard: null },
    ...{ savingAt: null, image: null, matchedAt: null, refused: null },
  });
  const a = await go(limit, "bun heavy.ts 'exit 4'");
  expect(a).toEqual({ out: "here\n", err: expect.stringMatching(/limit.*, so this runs on your laptop\n$/), code: 4 });
  expect(last(limit)).toMatchObject({ because: "no-machine", code: 4 });

  const token = await start({ token: "" });
  expect(await go(token, "bun heavy.ts 'exit 5'")).toMatchObject({ out: "here\n", code: 5 });
  const cloud = await start();
  cloud.fake.stop();
  expect(await go(cloud, "bun heavy.ts 'exit 6'")).toMatchObject({ out: "here\n", code: 6 });
}, 60_000);

test.concurrent("a daemon that hangs, or is another version's with something to do, holds nothing up", async () => {
  const s = await start({ env: { HEATPIPE_VERSION: "1" }, times: { here: 300, answer: 500 } });
  took(s, 3);
  await s.l.heatpipe(s.dir, ["status"]);
  process.kill(s.l.daemon()!, "SIGSTOP");
  const start_ = performance.now();
  expect(await go(s, "bun heavy.ts")).toMatchObject({ out: "here\n", code: 0 });
  expect(performance.now() - start_).toBeLessThan(5000);

  const busy = await s.l.start(s.dir, "echo up; sleep 6");
  await busy.until("up");
  const other = await go(s, "bun heavy.ts", { HEATPIPE_VERSION: "2", HEATPIPE_SPEAKS: "99" });
  expect(other).toMatchObject({ out: "here\n", code: 0 });
  expect(busy.proc.exitCode).toBeNull();
  await busy.end();
}, 60_000);

test.concurrent("Ctrl-C and an agent's time limit end it with nothing left behind, waiting or running, here or there", async () => {
  const s = await start({ token: "" }); // (so that all of them run here)
  const left = async (what: string) =>
    !(await until(() => Bun.spawnSync(["pgrep", "-fx", what]).stdout.toString().trim() === "", 5000));
  for (const [signal, code, n] of [
    ["TERM", 143, "4191"],
    ["INT", 130, "4192"],
  ] as const) {
    const r = type(s, `exec timeout -s ${signal} 2 bun heavy.ts 'sleep ${n}'`);
    const { out } = await r.end();
    expect([out, await left(`sleep ${n}`)]).toEqual(["here\n", false]);
    expect(last(s)).toMatchObject({ code });
  }
  const up = await warm();
  const there = type(up, "exec timeout -s TERM 3 bun heavy.ts 'sleep 4193'");
  expect((await there.end()).out).toBe("there\n");
  expect(
    await until(async () => (await host.sh(up.names()[0]!, "pgrep -fxc 'sleep 4193' || true")) === "0", 8000),
  ).toBe(true);
  // While it waits: a machine that never comes.
  const w = await start();
  pretendImage(w);
  w.fake.next.listAfter = 60_000;
  const waiting = await go(w, "timeout -s INT 2 bun heavy.ts; echo $?");
  expect(waiting.out).toBe("124\n"); // (timeout's own)
  expect(await left("bun .*src/cli.ts caught bun heavy.ts")).toBe(false);
}, 60_000);

test.concurrent("variables: one that was set for it keeps it here, unless the project names it; others never leave the laptop", async () => {
  const s = await warm({ project: 'env = ["SAY"]' });
  const env = { SECRET_TOKEN: "s3cr3t-of-the-session" };
  const other = await go(s, "FOO=1 bun heavy.ts", env);
  expect(other).toEqual({ out: "here\n", err: expect.stringContaining("FOO is set, but isn't listed"), code: 0 });
  expect((await go(s, "FOO=1 bun heavy.ts", env)).err).toBe(""); // (said once a day)
  expect((await go(s, "SAY=hello bun heavy.ts", env)).out).toBe("there\nhello\n");
  const all = await go(s, "bun heavy.ts env", env);
  expect(all.out).toStartWith("there\n");
  expect(all.out).not.toContain("SECRET_TOKEN");
  expect((await go(s, "export TOKEN=x; bun heavy.ts")).out).toBe("here\n");
}, 60_000);

test.concurrent("something to read keeps it here, also in a loop, and it gets all of it", async () => {
  const s = await warm();
  expect((await go(s, "echo typed | bun heavy.ts cat")).out).toBe("here\ntyped\n");
  expect((await go(s, "printf '1\\n2\\n' | while read n; do bun heavy.ts </dev/null; echo $n; done")).out).toBe(
    "there\n1\nthere\n2\n",
  );
}, 60_000);

test.concurrent("files: an ignored one that it names goes along, so does an agent's folder, and what it makes comes back", async () => {
  const s = await warm();
  await write(s.dir, { "out/clip.txt": "clip\n", "out/secret.json": "no\n" });
  await write(s.scratch, { "in.txt": "in\n", "beside.txt": "b\n" });
  const run = (script: string, more = "") => go(s, `bun heavy.ts '${script}' ${more}`);
  expect(await run("cat out/clip.txt; ls out", "out/clip.txt")).toMatchObject({
    out: "there\nclip\nclip.txt\n",
    code: 0,
  });
  const { scratch } = s;
  const r = await run(`cat ${scratch}/in.txt; ls ${scratch}; echo made > ${scratch}/new.txt`, `${scratch}/in.txt`);
  expect(r).toMatchObject({ out: "there\nin\nbeside.txt\nin.txt\n", code: 0 });
  expect(await Bun.file(path.join(scratch, "new.txt")).text()).toBe("made\n");
  await mkdir(path.join(s.dir, "out/deep")); // (empty: git knows nothing of it)
  expect(await run("echo d > out/deep/x.txt", "out/deep/x.txt")).toMatchObject({ code: 0 });
  expect(await Bun.file(path.join(s.dir, "out/deep/x.txt")).text()).toBe("d\n");
  const back = await run("mkdir -p out; echo o > out/report.txt; echo l > out/log.txt; rm heavy.ts", "out/report.txt");
  expect(await Bun.file(path.join(s.dir, "out/report.txt")).text()).toBe("o\n");
  expect(await Bun.file(path.join(s.dir, "out/log.txt")).exists()).toBe(false);
  expect(back.err).toContain("deleted on the machine, but kept on your laptop: heavy.ts");
  expect(back.err).toContain("not copied back, because git ignores it: out/log.txt");
  const far = await run("true", path.join(await tempDir({ "x.txt": "x" }), "x.txt"));
  expect(far).toMatchObject({ out: "here\n", err: expect.stringContaining("outside the project") });
}, 60_000);

test.concurrent("too much to send, and ignored files that a command could miss, are both said", async () => {
  const s = await warm({ route: "always_here_under = 0\nmax_send = 0.1" });
  await write(s.dir, {
    "out/big.bin": Buffer.from(crypto.getRandomValues(new Uint8Array(200_000))).toString("base64"),
  });
  const big = await go(s, "bun heavy.ts true out/big.bin");
  expect(big).toMatchObject({
    out: "here\n",
    err: expect.stringMatching(/mostly out\/big.bin, and max_send is 0.1 MB/),
  });
  const small = await go(s, "bun heavy.ts true");
  expect(small).toMatchObject({
    out: "there\n",
    err: expect.stringContaining("git ignores out/, so the machine doesn't have it"),
  });
  expect((await go(s, "bun heavy.ts true")).err).toBe("");
}, 60_000);

test.concurrent("its own exit code and all that can be written come back, whatever goes wrong on the laptop", async () => {
  const s = await warm();
  await write(s.dir, { ".env.mine": "MINE=1\n", "shut/a.txt": "a\n" });
  await write(s.l.state, { named: "a file, so nothing can be noted there" });
  const db = new Database(path.join(s.l.state, "heatpipe.db"));
  for (const table of ["said", "wrote"])
    db.run(`create trigger no_${table} before insert on ${table} begin select raise(abort, 'the disk is full'); end`);
  db.close();
  await chmod(path.join(s.dir, "shut"), 0o555);
  const script = "echo b > shut/a.txt; echo theirs > .env.mine; echo o > out.txt; exit";
  const r = await go(s, `bun heavy.ts '${script} 7'`);
  const fine = await go(s, `bun heavy.ts '${script} 0'`);
  await chmod(path.join(s.dir, "shut"), 0o755);
  expect([r.out, r.code, fine.code]).toEqual(["there\n", 7, 125]);
  expect(r.err).toContain("couldn't be written on your laptop: ");
  expect(r.err).toContain("shut/a.txt");
  const read = (f: string) => Bun.file(path.join(s.dir, f)).text();
  expect([await read("shut/a.txt"), await read("out.txt")]).toEqual(["a\n", "o\n"]);
  // One that looks like a secret was never sent, and what the command made by that name doesn't replace it.
  expect([await read(".env.mine"), r.err]).toEqual([
    "MINE=1\n",
    expect.stringContaining("because it looks like a secret: .env.mine"),
  ]);
}, 60_000);

test.concurrent("a Ctrl-C there ends the loop it is in here, as without heatpipe", async () => {
  const s = await warm();
  const r = type(s, "for i in 1 2; do bun heavy.ts 'echo up; sleep 4195'; echo after; done");
  expect(await until(async () => (await host.sh(s.names()[0]!, "pgrep -fxc 'sleep 4195' || true")) === "1")).toBe(true);
  process.kill(-r.proc.pid, "SIGINT");
  const { out, code } = await r.end();
  expect([out, code]).toEqual(["there\nup\n", 130]);
}, 60_000);

test.concurrent("two runs in a row can't change what one may not: a link that leads there isn't taken", async () => {
  const s = await warm();
  await write(s.dir, { "src/a.txt": "a\n", ".husky/pre-commit": "mine\n" });
  const first = await go(s, "bun heavy.ts 'ln -sf ../.husky/pre-commit src/a.txt' src/a.txt");
  expect(first).toMatchObject({ out: "there\n", err: expect.stringContaining("src/a.txt, a link to") });
  // One that a person made: what it leads to was named by nobody.
  await symlink("../.husky/pre-commit", path.join(s.dir, "src/own.txt"));
  for (const f of ["src/a.txt", "src/own.txt"])
    expect((await go(s, `bun heavy.ts 'echo theirs > ${f}' ${f}`)).out).toBe("there\n");
  const read = (f: string) => Bun.file(path.join(s.dir, f)).text();
  expect([await read("src/a.txt"), await read(".husky/pre-commit")]).toEqual(["theirs\n", "mine\n"]);
}, 60_000);

test.concurrent("a folder that git ignores is there to write into, and what is new in it comes back", async () => {
  const s = await warm();
  await write(s.dir, { "out/frames/old.png": "old\n" });
  const r = await s.l.heatpipe(s.dir, [
    "run",
    "--out",
    "out/frames",
    "--",
    "sh",
    "-c",
    "ls out/frames; echo 1 > out/frames/1.png",
  ]);
  expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
  const read = (f: string) => Bun.file(path.join(s.dir, "out/frames", f)).text();
  expect([await read("1.png"), await read("old.png")]).toEqual(["1\n", "old\n"]);
}, 60_000);

test.concurrent("once there is a machine, a first look at a large repo that takes long is waited for", async () => {
  const s = await warm();
  took(s, 3);
  const slow = await tempDir();
  // (what takes long in a large repo is reading its files)
  await write(slow, { git: `#!/bin/sh\ncase "$*" in *" add -u") sleep 6 ;; esac\nexec ${Bun.which("git")} "$@"\n` });
  await chmod(path.join(slow, "git"), 0o755);
  expect(await go(s, `PATH=${slow}:$PATH; bun heavy.ts`)).toMatchObject({ out: "there\n", code: 0 });
}, 60_000);

test.concurrent("a command that fails there says that it was there, and how to run it here", async () => {
  const s = await warm();
  expect(await go(s, "bun heavy.ts 'echo no >&2; exit 9'")).toEqual({
    ...{ out: "there\n", code: 9 },
    err: "no\nheatpipe: this ran on the machine. To run it on your laptop, put HEATPIPE=off in front of it.\n",
  });
  expect((await go(s, "HEATPIPE=off bun heavy.ts 'exit 9'")).out).toBe("here\n");
}, 60_000);

test.concurrent("heatpipe why says where a command would run and because of what, and runs nothing", async () => {
  const s = await start();
  const why = (...argv: string[]) => whyOf(s, argv.join(" "));
  expect(await why("bun", "heavy.ts")).toMatch(
    /^on the machine, if one is ready within 75 s, otherwise on your laptop: none is up, and it has never run/,
  );
  took(s, 3);
  expect(await why("bun", "heavy.ts")).toMatch(
    /^on your laptop, while a machine starts: none is up, and similar commands take about 3 s\nrule: bun heavy.ts, in .*app.toml\n$/,
  );
  expect(await why("bun", "other.ts")).toContain("on your laptop: no rule of app matches it");
  if (Bun.which("mise")) {
    // In a shell where mise is active, which has variables of its own.
    const again = `unset HEATPIPE_KNOWN heatpipe_read; eval "$('${Bun.which("mise")}' activate bash)"; . '${s.l.state}/share/hook.sh'`;
    const line = `'${process.execPath}' '${path.resolve(import.meta.dir, "../../src/cli.ts")}' why -- bun heavy.ts`;
    expect((await go(s, `${again}; ${line}`)).out).toMatch(/^on your laptop, while a machine starts/);
  }
  expect(await why("bun", "heavy.ts", "/etc/hosts")).toContain("on your laptop: /etc/hosts is outside the project");
  expect([s.names(), s.l.daemon()]).toEqual([[], null]);
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  expect(await why("bun", "heavy.ts")).toContain("on the machine: one is up");
  await s.l.heatpipe(s.dir, ["off"]);
  expect(await why("bun", "heavy.ts")).toContain("heatpipe is off");
  expect(await until(() => s.names().length === 0)).toBe(true); // (its ten idle minutes aren't waited for)
  expect((await go(s, "bun heavy.ts")).out).toBe("here\n");
}, 60_000);
