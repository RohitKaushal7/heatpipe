import { afterAll, beforeAll, expect, test } from "bun:test";
import { sh, write } from "../fixtures.ts";
import { byHand, closeLaptops, laptop, repo } from "./laptop.ts";
import { type Machine, startMachine } from "./machine.ts";

beforeAll(async () => void (await startMachine()), 300_000); // (so that the images are there)
afterAll(closeLaptops);

const FAST = { here: 150, quiet: 400 };
/** A project with a base, at an owner's repo of its own name, so that no two tests share one. */
async function start(o: { install?: string; warm?: string; times?: Record<string, number> } = {}) {
  const name = `p${crypto.randomUUID().slice(0, 6)}`;
  const dir = await repo({ "a.txt": "main\n", "lock.yaml": "1\n" }, name);
  const m: Machine = await startMachine(name); // (its own: it has to be quiet when nothing of this test runs)
  const l = await laptop({ config: byHand(m), times: { ...FAST, ...o.times } });
  const configure = (install: string) =>
    write(l.configDir, {
      [`projects/${name}.toml`]: `repo = "github.com/acme/${name}"\n[base]\ninstall = '''${install}'''\nwarm = '''${o.warm ?? "true"}'''\npackages = ["node_modules"]\nkept = ["/tmp/kept"]\ndeps = ["lock.yaml"]\n`,
    });
  await configure(o.install ?? "mkdir -p node_modules; cat a.txt > node_modules/of");
  const bases = async () =>
    Number(await m.sh(`ls /var/lib/heatpipe/projects/${name}-*/bases/*.json 2>/dev/null | grep -vc current || true`));
  return { name, dir, l, m, configure, bases, run: (...cmd: string[]) => l.heatpipe(dir, ["run", "--", ...cmd]) };
}
type Fresh = Awaited<ReturnType<typeof start>>;
/** Someone's work is merged, and fetched here. The branch at hand stays where it is. */
function mainMoves(p: Fresh, text: string) {
  sh(p.dir, "git", "checkout", "-q", "-b", "side", "refs/remotes/origin/main");
  Bun.spawnSync(["sh", "-c", `echo ${text} > a.txt`], { cwd: p.dir });
  sh(p.dir, "git", "commit", "-qam", text);
  sh(p.dir, "git", "update-ref", "refs/remotes/origin/main", "side");
  sh(p.dir, "git", "checkout", "-q", "main");
  sh(p.dir, "git", "branch", "-q", "-D", "side");
}
const until = async (what: () => Promise<boolean>, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(80)) if (await what()) return true;
  return false;
};

test.concurrent("a base that isn't there is built before the first run, which says so; the second says nothing", async () => {
  const p = await start();
  const first = await p.run("cat", "node_modules/of");
  expect([first.code, first.stdout]).toEqual([0, "main\n"]);
  expect(first.stderr).toContain("preparing packages");
  expect(first.stderr).not.toContain("installs them first");
  expect(await p.run("cat", "node_modules/of")).toEqual({ code: 0, stdout: "main\n", stderr: "" });
  expect(await p.bases()).toBe(1);
}, 60_000);

test.concurrent("two first commands at once: one base, and both are right", async () => {
  const p = await start({ install: "sleep 0.5; mkdir -p node_modules; echo x >> node_modules/of" });
  const both = await Promise.all([p.run("cat", "node_modules/of"), p.run("cat", "node_modules/of")]);
  expect(both.map((r) => [r.code, r.stdout])).toEqual([
    [0, "x\n"],
    [0, "x\n"],
  ]);
  expect(await p.bases()).toBe(1);
}, 60_000);

test.concurrent("main moves: a new base is built when nobody runs anything, and a run meanwhile starts at once on the old one", async () => {
  const p = await start({
    install: "mkdir -p node_modules; cat a.txt > node_modules/of; [ $(cat a.txt) = main ] || sleep 5",
  });
  await p.run("true");
  mainMoves(p, "newer");
  const key = `ls /var/lib/heatpipe/projects/ | grep ^${p.name}`;
  const building = async () =>
    (await p.m.sh(`ls -d /var/lib/heatpipe/projects/$(${key})/building-* 2>/dev/null | wc -l`)) !== "0";
  expect(await until(building)).toBe(true);
  expect((await p.run("cat", "node_modules/of")).stdout).toBe("main\n");
  expect([await building(), await p.bases()]).toEqual([true, 1]); // (it didn't wait for that)
  expect(await until(async () => (await p.bases()) === 2)).toBe(true);
  expect((await p.run("cat", "node_modules/of")).stdout).toBe("newer\n");
  expect((await p.run("cat", "a.txt")).stdout).toBe("main\n"); // (the branch at hand, on the newer base)
}, 60_000);

test.concurrent("a changed [base] in the configuration gives a new one too", async () => {
  const p = await start();
  await p.run("true");
  await p.configure("mkdir -p node_modules; echo changed > node_modules/of");
  await p.run("true");
  expect(await until(async () => (await p.bases()) === 2)).toBe(true);
  expect((await p.run("cat", "node_modules/of")).stdout).toBe("changed\n");
}, 60_000);

test.concurrent("a new base that can't be built: the old one stays, status says why, and it is tried once", async () => {
  const p = await start({
    install:
      "mkdir -p node_modules; cat a.txt > node_modules/of; if [ $(cat a.txt) = broken ]; then echo tried >> /tmp/kept/tries; echo no such package; exit 3; fi",
  });
  await p.run("true");
  mainMoves(p, "broken");
  const said = async () => (await p.l.heatpipe(p.dir, ["status"])).stdout;
  expect(await until(async () => (await said()).includes("no such package"))).toBe(true);
  expect((await p.run("cat", "node_modules/of")).stdout).toBe("main\n");
  const log = async () => (await Bun.file(`${p.l.state}/daemon.log`).text()).split("no such package").length - 1;
  const times = await log();
  await Bun.sleep(1500);
  expect(await log()).toBe(times);
  mainMoves(p, "mended");
  expect(await until(async () => (await p.bases()) === 2)).toBe(true);
  expect((await p.run("cat", "node_modules/of")).stdout).toBe("mended\n");
  expect(await said()).not.toContain("no such package");
}, 60_000);

test.concurrent("the very first base can't be built: the command runs without one, and the next doesn't try again", async () => {
  const p = await start({
    install: "mkdir -p node_modules; echo own > node_modules/of",
    warm: "echo the warm-up broke; exit 5",
  });
  const first = await p.run("cat", "node_modules/of");
  expect([first.code, first.stdout]).toEqual([0, "own\n"]);
  expect(first.stderr).toContain("the warm-up broke");
  const second = await p.run("cat", "node_modules/of");
  expect([second.code, second.stdout]).toEqual([0, "own\n"]);
  expect(second.stderr).not.toContain("the warm-up broke");
}, 60_000);

test.concurrent("only projects used on this machine since it started get a new base unasked", async () => {
  const p = await start();
  await p.run("true");
  mainMoves(p, "newer");
  process.kill(p.l.daemon()!, "SIGKILL"); // (the next daemon knows of no project)
  const other = await repo({ "b.txt": "b\n" }, `o${p.name}`);
  await p.l.heatpipe(other, ["run", "--", "true"]);
  await Bun.sleep(1800);
  expect(await p.bases()).toBe(1);
  await p.run("true");
  expect(await until(async () => (await p.bases()) === 2)).toBe(true);
}, 60_000);
