import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { cpus, freemem, networkInterfaces } from "node:os";
import path from "node:path";
import { lookAtBox, lookAtHost, makeBox, removeBox } from "../../src/laptop/box.ts";
import type { FromDaemon, ToDaemon } from "../../src/laptop/messages.ts";
import { connectWire } from "../../src/shared/wire.ts";
import { randomFrom } from "../chaos.ts";
import { executable, sh, write } from "../fixtures.ts";
import { desk, onDesk } from "./box.ts";
import { docker, RUN } from "./images.ts";
import { closeLaptops, type Laptop, laptop, repo } from "./laptop.ts";

// The real thing: Docker on this laptop makes the container, and heatpipe gets into it as it would on a desktop.

let d: Awaited<ReturnType<typeof desk>>;
let l: Laptop;
let dir: string;
beforeAll(async () => {
  d = await desk("life");
  l = await laptop({ config: onDesk(), env: d.env, times: { here: 300 } });
  dir = await repo();
  // An address that isn't a private one, as a server has.
  await write(d.bin, { ip: '#!/bin/sh\necho "2: eth0    inet 198.51.100.7/24 scope global eth0"\n/usr/bin/ip "$@"\n' });
  await executable(path.join(d.bin, "ip"));
}, 300_000);
afterAll(async () => {
  await closeLaptops();
});
const run = (...command: string[]) => l.heatpipe(dir, ["run", "--", ...command]);
function raise(message: string): never {
  throw new Error(message);
}

test("an ordinary command never puts anything on a machine: it says who can", async () => {
  const r = await run("true");
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("heatpipe init")]);
  expect(await d.exists()).toBe(false);
}, 60_000);

test("made once, it runs a command on the exact folder, with its limits and without a port", async () => {
  const host = await lookAtHost(d.account);
  expect(host).toMatchObject({ system: "Linux", arch: "x86_64" });
  expect(host.cpus).toBeGreaterThan(1);
  await makeBox(d.account, { memory: 1024 ** 3, cpus: 2 }, () => {});
  await write(dir, { "b.txt": "not committed\n" });
  const r = await run("sh", "-c", "cat b.txt; nproc; id -un");
  expect([r.code, r.stdout]).toEqual([0, "not committed\n2\nhp\n"]);
  const said = await d.inspect(
    "{{.HostConfig.Privileged}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.PortBindings}}",
  );
  expect(said).toBe(`false ${1024 ** 3} ${1024 ** 3} map[]`);
}, 120_000);

test("it sees none of the machine's own devices", async () => {
  const seen = (await d.sh("ls /dev")).split("\n");
  expect(seen).toContain("loop0");
  expect(seen.filter((f) => /^(sd|nvme|vd|dm-|tty\d|vcs|input|dri|watchdog|mem|kmsg)/.test(f))).toEqual([]);
}, 30_000);

test("a run reaches the internet's side of the network, but not the machine, its network or its tailnet", async () => {
  const server = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { open: (s) => void s.end("hello"), data() {} } });
  try {
    const own = Object.values(networkInterfaces())
      .flat()
      .filter((a) => a!.family === "IPv4" && !a!.internal)
      .map((a) => a!.address);
    expect(own.length).toBeGreaterThan(0);
    const ask = (ip: string, port: number) => `timeout 3 bash -c 'cat </dev/tcp/${ip}/${port}' 2>/dev/null || echo no`;
    // By every address it has, and for root as a proof that somebody is there. (What the laptop's own firewall stops says nothing.)
    const there: string[] = [];
    for (const ip of own) if ((await d.sh(ask(ip, server.port))) === "hello") there.push(ip);
    for (const ip of there) expect([ip, (await run("bash", "-c", ask(ip, server.port))).stdout]).toEqual([ip, "no\n"]);
    // A public address of the machine's own.
    await d.sh(
      'ip addr add 198.51.100.7/32 dev lo; (while true; do echo hello | bun -e \'require("net").createServer((s) => s.end("hello")).listen(8099, "198.51.100.7")\'; done) >/dev/null 2>&1 & sleep 1',
    );
    expect(await d.sh(ask("198.51.100.7", 8099))).toBe("hello");
    expect((await run("bash", "-c", ask("198.51.100.7", 8099))).stdout).toBe("no\n");
    // Its own localhost is its own.
    const mine = await run(
      "bash",
      "-c",
      `bun -e 'require("net").createServer((s) => s.end("mine")).listen(8098, "127.0.0.1", async () => { const t = await new Response(Bun.spawn(["bash", "-c", "cat </dev/tcp/127.0.0.1/8098"]).stdout).text(); console.log(t); process.exit(0) })'`,
    );
    expect(mine.stdout).toBe("mine\n");
  } finally {
    server.stop(true);
  }
}, 120_000);

/** What a folder holds: every file with its contents, whether it can be run, and where links lead. */
const LIST = `export LC_ALL=C; find . -name .git -prune -o -type l -printf 'link %P -> %l\\n' -o -type f -perm -u+x -printf 'runs %P\\n' -o -type f -printf 'file %P\\n' | sort
find . -name .git -prune -o -type f -print0 | sort -z | xargs -0r sha256sum`;
const SEEDS = (process.env.HEATPIPE_SEED ?? "1,2,3").split(",").map(Number);
test.each(SEEDS)(
  "whatever was edited, a command finds exactly the laptop's files (seed %d)",
  async (seed) => {
    const random = randomFrom(seed);
    const pick = <T>(all: T[]): T => all[Math.floor(random() * all.length)]!;
    const project = await repo(
      { "a.txt": "one\n", "d/b": "two\n", ".gitattributes": "* text=auto\n" },
      `edits-${seed}`,
    );
    const names = ["a.txt", "b", "with space", "ünï", "-dash", "d/b", "d/c", "e/f/g", "quo'te"];
    for (let round = 0; round < 12; round++) {
      for (let n = 1 + Math.floor(random() * 6); n > 0; n--) {
        const file = path.join(project, pick(names));
        await mkdir(path.dirname(file), { recursive: true });
        const what = random();
        await rm(file, { force: true });
        if (what < 0.15) continue;
        if (what < 0.3) await symlink(pick(names), file);
        else await writeFile(file, `${random()}${pick(["\n", "\r\n", "\0", ""])}`, { mode: pick([0o644, 0o755]) });
      }
      if (random() < 0.3) sh(project, "git", "add", "-A");
      if (random() < 0.15) sh(project, "git", "commit", "-qam", "more", "--allow-empty");
      const there = await l.heatpipe(project, ["run", "--", "bash", "-c", LIST]);
      const here = Bun.spawnSync(["bash", "-c", LIST], { cwd: project }).stdout.toString();
      expect([round, there.code, there.stdout]).toEqual([round, 0, here]);
    }
  },
  60_000,
);

test("a base that a power cut has damaged goes, and the project gets a new one", async () => {
  const file = path.join(l.configDir, "projects/power.toml");
  await write(l.configDir, {
    "projects/power.toml": `repo = "github.com/acme/power"\n[base]\ninstall = "mkdir -p node_modules; echo x > node_modules/x"\npackages = ["node_modules"]\nkept = ["~/cache"]\nwarm = "mkdir -p ~/cache; echo warm > ~/cache/w"\n`,
  });
  const project = await repo({ "p.txt": "p\n" }, "power");
  const see = ["run", "--", "bash", "-c", "cat p.txt node_modules/x ~/cache/w"];
  const bases = "/var/lib/heatpipe/projects/power-*/bases";
  expect(await l.heatpipe(project, see)).toMatchObject({ code: 0, stdout: "p\nx\nwarm\n" });
  const runner = "/var/lib/heatpipe/runner-*.js";
  for (const file of ["*.kept.sqfs", "*.index", "*.sqfs", "current.json", "*.json"]
    .map((f) => `${bases}/${f}`)
    .concat(runner)) {
    const which = path.basename(file);
    await d.sh(`truncate -s 0 ${file}`);
    await docker("restart", "-t", "2", d.name);
    // At once without it; and with a new one as soon as the laptop has heard that this one is gone, which takes a word or two.
    expect([which, await l.heatpipe(project, ["run", "--", "cat", "p.txt"])]).toMatchObject([
      which,
      { code: 0, stdout: "p\n" },
    ]);
    let last = "";
    for (let i = 0; i < 20 && !last.includes("warm"); i++, await Bun.sleep(200)) {
      last = (await l.heatpipe(project, see)).stdout;
      expect([which, last]).toEqual([which, expect.stringMatching(/^p\nx\n(warm\n)?$/)]);
    }
    expect([which, last]).toEqual([which, "p\nx\nwarm\n"]);
  }
  await rm(file);
}, 120_000);

test("a project that nobody uses any more goes by itself, and starts anew when somebody does", async () => {
  const [config, before] = [path.join(l.configDir, "projects/shop.toml"), await d.sh("ls /var/lib/heatpipe/projects")];
  await write(l.configDir, {
    "projects/shop.toml": `repo = "github.com/acme/shop"\n[base]\ninstall = "mkdir -p node_modules; echo x > node_modules/x"\npackages = ["node_modules"]\n`,
  });
  const shop = await repo({ "s.txt": "s\n" }, "shop");
  const see = ["run", "--", "cat", "s.txt", "node_modules/x"];
  expect(await l.heatpipe(shop, see)).toMatchObject({ code: 0, stdout: "s\nx\n" });
  expect(await d.sh("ls /run/heatpipe/bases; grep -c squashfs /proc/mounts")).toMatch(/shop-\w+\n[1-9]/);
  const times = async (set: string) => {
    const file = "/etc/systemd/system/heatpipe-runner.service.d/times.conf";
    await d.sh(
      `${set ? `printf '%s\\n' '[Service]' "Environment='HEATPIPE_TIMES=${set.replaceAll('"', '\\"')}'" > ${file}` : `rm ${file}`}; systemctl daemon-reload; systemctl restart heatpipe-runner`,
    );
  };
  await times('{"clean":300,"unused":4000}');
  // (the connection that is kept ready for its next command would know a store that is gone)
  expect(await l.heatpipe(shop, see)).toMatchObject({ code: 0, stdout: "s\nx\n" });
  for (let i = 0; i < 100 && (await d.sh("ls /var/lib/heatpipe/projects")) !== ""; i++) await Bun.sleep(100);
  expect(before).not.toBe("");
  expect(
    await d.sh("ls /var/lib/heatpipe/projects /run/heatpipe/bases | grep -c shop; grep -c squashfs /proc/mounts; true"),
  ).toBe("0\n0");
  expect(await l.heatpipe(shop, see)).toMatchObject({ code: 0, stdout: "s\nx\n" });
  await times("");
  await rm(config);
}, 90_000);

test("a command that takes more memory than there is ends alone, and heatpipe says why", async () => {
  const other = await l.start(dir, "echo ready; sleep 6; echo done");
  await other.until("ready");
  const r = await run("bun", "-e", "const all = []; for (;;) all.push(new Uint8Array(50e6).fill(1))");
  expect(r.code).not.toBe(0);
  expect(r.stderr).toContain("the machine (1 GB) ran out of memory");
  expect(r.stderr).toContain("raise memory in the account's configuration");
  // The container's first process holds up all the others, so the kernel has to think of it last. And a command before anything else.
  expect(await d.sh("cat /proc/1/oom_score_adj")).toBe("-900");
  expect((await run("cat", "/proc/self/oom_score_adj")).stdout).toBe("0\n");
  expect(await other.end()).toMatchObject({ code: 0, stdout: "ready\ndone\n" });
}, 90_000);

test("it says what else the machine does: this laptop's programs, and not what a command does in the container", async () => {
  /** What all cores have done since the start, and what of it was the container's, in seconds. */
  const counted = async () => {
    const t = (await Bun.file("/proc/stat").text()).split("\n")[0]!.trim().split(/\s+/).slice(1, 9).map(Number); // biome-ignore format: a line
    const own = Number(/usage_usec (\d+)/.exec(await d.sh("cat /sys/fs/cgroup/cpu.stat"))![1]) / 1e6;
    return { at: performance.now() / 1000, busy: (t.reduce((a, b) => a + b, 0) - t[3]! - t[4]!) / 100, own };
  };
  const inside = await l.start(dir, "echo up; timeout 37 sh -c 'while :; do :; done'; true");
  await inside.until("up");
  const spin = Array.from({ length: 3 }, () => Bun.spawn(["timeout", "37", "sh", "-c", "while :; do :; done"]));
  await Bun.sleep(2000);
  const before = await counted();
  await Bun.sleep(31_000); // (it is what the last half a minute had)
  const after = await counted();
  const wire = await connectWire<FromDaemon, ToDaemon>(path.join(l.sockets, "daemon.sock"));
  const frames = wire.frames();
  await frames.next(); // (its hello)
  await wire.send({ t: "status", live: true });
  const got = (await frames.next()).value!.msg;
  wire.close();
  const { whole } = (got.t === "status" && got.status.hands[0]!.use!.load) || raise("no load");
  const others = (after.busy - before.busy - (after.own - before.own)) / (after.at - before.at);
  expect(others).toBeGreaterThan(2); // (whatever else this laptop does)
  expect(Math.abs(whole!.others - others)).toBeLessThan(0.5 + others * 0.25);
  expect(whole!.cpus).toBe(cpus().length);
  expect(whole!.ramFree / freemem()).toBeGreaterThan(0.8); // (what can be had is at least what is free)
  await Promise.all([inside.end(), ...spin.map((p) => p.exited)]);
}, 120_000);

test("other limits in the configuration count from the next command on, in the same container", async () => {
  const id = await d.inspect("{{.Id}}");
  await write(l.configDir, { "config.toml": onDesk("memory = 1.5\ncpus = 1") });
  await run("true");
  for (let i = 0; i < 100 && (await d.inspect("{{.HostConfig.CpusetCpus}}")) !== "0-0"; i++) await Bun.sleep(50);
  expect(await d.inspect("{{.Id}} {{.HostConfig.CpusetCpus}} {{.HostConfig.Memory}}")).toBe(
    `${id} 0-0 ${1.5 * 1024 ** 3}`,
  );
  expect((await run("nproc")).stdout).toBe("1\n");
}, 60_000);

test("after a restart of the machine it is there again, with what it had", async () => {
  await docker("restart", "-t", "2", d.name);
  const r = await run("cat", "b.txt");
  expect([r.code, r.stdout]).toEqual([0, "not committed\n"]);
}, 90_000);

test("one that somebody stopped stays so, and heatpipe says how to start it", async () => {
  await docker("stop", "-t", "2", d.name);
  const r = await run("true");
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining(`docker start ${d.name}`)]);
  await docker("start", d.name);
  expect((await run("true")).code).toBe(0);
}, 90_000);

/** What "docker" is on the desk for as long as something goes on. */
async function withDocker(script: string, work: () => Promise<void>) {
  await write(d.env.HP_DESK, { docker: `#!/bin/sh\n${script}\n` });
  await executable(path.join(d.env.HP_DESK, "docker"));
  try {
    await work();
  } finally {
    await rm(path.join(d.env.HP_DESK, "docker"));
  }
}
const REAL = `exec ${Bun.which("docker")} "$@"`;
const fence = () =>
  d.sh("systemctl is-active heatpipe-firewall; nft list table inet heatpipe 2>/dev/null | grep -c reject; true");
/** The same laptop, whose daemon has ended. */
async function newDaemon() {
  const pid = l.daemon();
  if (pid) process.kill(pid, "SIGKILL");
  l.cut();
  await Bun.sleep(200);
}

test("a container that was only half made is set up as what it is, with its firewall", async () => {
  await d.sh(
    "rm -rf /etc/heatpipe /usr/local/lib/heatpipe/setup-version; systemctl disable --now -q heatpipe-firewall; nft flush ruleset",
  );
  const other = await laptop({ config: onDesk("memory = 1.5\ncpus = 1"), env: d.env, times: { here: 300 } });
  expect((await other.heatpipe(dir, ["run", "--", "cat", "b.txt"])).stdout).toBe("not committed\n");
  expect(await fence()).toMatch(/^active\n[1-9]/);
  expect(await d.sh("ls /etc/heatpipe")).toBe("box");
}, 90_000);

test("without its firewall nothing runs there, and heatpipe says so", async () => {
  await d.sh("cd /usr/local/lib/heatpipe; cp firewall.nft good; echo 'no rules at all' >> firewall.nft");
  await docker("restart", "-t", "2", d.name);
  const r = await run("echo", "ran");
  expect([r.code, r.stdout, r.stderr]).toEqual([
    125,
    "",
    expect.stringContaining("firewall in heatpipe's container didn't load"),
  ]);
  await d.sh("cd /usr/local/lib/heatpipe; mv good firewall.nft");
  expect((await run("echo", "ran")).stdout).toBe("ran\n");
}, 90_000);

test("an address that the machine has since its last start is out of reach from the first command on", async () => {
  await newDaemon();
  await docker("restart", "-t", "2", d.name);
  // Another laptop is there first, and the machine gets its new address only after that.
  const early = await laptop({ config: onDesk("memory = 1.5\ncpus = 1"), env: d.env, times: { here: 300 } });
  expect((await early.heatpipe(dir, ["run", "--", "true"])).code).toBe(0);
  await write(d.bin, {
    ip: '#!/bin/sh\necho "2: eth0    inet 198.51.100.8/24 scope global eth0"\necho "2: eth0    inet6 2001:db8:7::5/64 scope global"\necho "2: eth0    inet6 2001:db8:9::7/128 scope global"\n',
  });
  await executable(path.join(d.bin, "ip"));
  await d.sh(
    `for i in $(seq 100); do systemctl is-system-running 2>/dev/null | grep -qE 'running|degraded' && break; sleep 0.05; done; ip addr add 198.51.100.8/32 dev lo; systemd-run -q --unit=there bun -e 'for (const h of ["198.51.100.8"]) require("net").createServer((s) => s.end("hello")).listen(8099, h)'; sleep 0.5`,
  );
  const ask = "timeout 3 bash -c 'cat </dev/tcp/198.51.100.8/8099' 2>/dev/null || echo no";
  expect(await d.sh(ask)).toBe("hello");
  expect(await run("bash", "-c", ask)).toMatchObject({ code: 0, stdout: "no\n", stderr: "" });
  // Names are asked for where the container is told to and nowhere else around: not at a name server at home, nor at the machine's own.
  await d.sh(
    `ip addr add 10.9.9.9/32 dev lo; systemd-run -q --unit=names bun -e 'for (const h of ["10.9.9.9", "198.51.100.8"]) require("net").createServer((s) => s.end("hello")).listen(53, h)'; sleep 0.5`,
  );
  for (const at of ["10.9.9.9", "198.51.100.8"]) {
    const names = `timeout 3 bash -c 'cat </dev/tcp/${at}/53' 2>/dev/null || echo no`;
    expect([at, await d.sh(names)]).toEqual([at, "hello"]);
    expect([at, (await run("bash", "-c", names)).stdout]).toEqual([at, "no\n"]);
  }
  expect((await run("getent", "hosts", "github.com")).stdout).toContain("github.com");
  // At home every other device has a public address of the same IPv6 network, also where each is given out by itself.
  const six = await d.sh("nft list set inet heatpipe host6");
  for (const net of ["2001:db8:7::/64", "2001:db8:9::/64"]) expect(six).toContain(net);
}, 90_000);

test("a machine whose addresses can't be read gets no commands", async () => {
  const silent = "#!/bin/sh\nexit 1\n";
  await write(d.env.HP_DESK, { ip: silent, hostname: silent });
  await Promise.all(["ip", "hostname"].map((f) => executable(path.join(d.env.HP_DESK, f))));
  try {
    await expect(lookAtBox(d.account, null)).rejects.toThrow("can't read that machine's network addresses");
  } finally {
    await Promise.all(["ip", "hostname"].map((f) => rm(path.join(d.env.HP_DESK, f))));
  }
}, 30_000);

test("Docker's warnings are no answer, and its silence isn't one either", async () => {
  await withDocker(`echo "WARNING: Error loading config file: /root/.docker/config.json" >&2\n${REAL}`, async () => {
    const { box } = await lookAtBox(d.account, null);
    expect(box).toMatchObject({ id: await d.inspect("{{.Id}}"), running: true });
    expect((await lookAtHost(d.account)).docker).toMatch(/^\d+\./);
  });
  const stopped = "dial unix /var/run/docker.sock: connect: no such file or directory";
  await withDocker(`echo "failed to connect to the docker API: ${stopped}" >&2; exit 1`, async () => {
    await expect(lookAtBox(d.account, null)).rejects.toThrow("no such file or directory");
    // (once this was taken for "there is none", and the record of it was gone)
    const r = await l.heatpipe(dir, ["remove", "desk", "--force"]);
    expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("failed to connect")]);
  });
  expect(l.db().box("desk")?.id).toBe(await d.inspect("{{.Id}}"));
}, 60_000);

test("a laptop that says nothing of limits leaves those that another has set", async () => {
  const limits = "{{.HostConfig.Memory}} {{.HostConfig.CpusetCpus}}";
  const before = await d.inspect(limits);
  const other = await laptop({ config: onDesk(""), env: d.env, times: { here: 300 } });
  expect(await other.heatpipe(dir, ["run", "--", "nproc"])).toMatchObject({ code: 0, stdout: "1\n", stderr: "" });
  expect(await d.inspect(limits)).toBe(before);
}, 60_000);

test("a container that another laptop has made anew is found by the first command", async () => {
  await newDaemon();
  await removeBox(d.account, await d.inspect("{{.Id}}"));
  await makeBox(d.account, { memory: 1.5 * 1024 ** 3, cpus: 1 }, () => {});
  const r = await run("cat", "b.txt");
  expect(r).toMatchObject({ code: 0, stdout: "not committed\n" });
}, 90_000);

test("one that can't be made leaves nothing", async () => {
  process.env.HEATPIPE_BOX = `${d.name}-never`;
  try {
    await expect(makeBox(d.account, { memory: 1024 ** 3, cpus: 9999 }, () => {})).rejects.toThrow(/cpu/i);
  } finally {
    process.env.HEATPIPE_BOX = d.name;
  }
  expect(await docker("ps", "-aq", "--filter", `name=${d.name}-never`)).toBe("");
  expect(await docker("volume", "ls", "-q", "--filter", `name=${d.name}-never`)).toBe("");
}, 60_000);

test("only heatpipe's own container is ever removed, by its id and its label", async () => {
  const id = await d.inspect("{{.Id}}");
  const other = `heatpipe-test-${RUN}-box-other`;
  const theirs = await docker("run", "-d", "--name", other, "--entrypoint", "sleep", d.env.HEATPIPE_BOX_IMAGE, "300");
  await expect(removeBox(d.account, theirs)).rejects.toThrow("isn't heatpipe's");
  await expect(removeBox(d.account, "0".repeat(64))).rejects.toThrow("no longer exists");
  await expect(removeBox(d.account, d.name)).rejects.toThrow("can't be a container");
  await expect(removeBox(d.account, id.slice(0, 12))).rejects.toThrow("can't be a container");
  expect(await docker("ps", "-q", "--filter", `name=^${other}$`)).not.toBe("");
  // Somebody else's container that has the name: it isn't used, entered or changed either.
  process.env.HEATPIPE_BOX = other;
  try {
    await expect(lookAtBox(d.account, "ssh-ed25519 AAAA me")).rejects.toThrow("heatpipe didn't create");
    await expect(makeBox(d.account, { memory: 1024 ** 3, cpus: 1 }, () => {})).rejects.toThrow(/in use|Conflict/);
  } finally {
    process.env.HEATPIPE_BOX = d.name;
  }
  const changed = "ls /root/.ssh/authorized_keys /etc/heatpipe/box /usr/local/lib/heatpipe 2>/dev/null || true";
  expect(await docker("exec", other, "sh", "-c", changed)).toBe("");

  await removeBox(d.account, id);
  expect(await d.exists()).toBe(false);
  expect(await docker("volume", "ls", "-q", "--filter", `name=^${d.name}-data$`)).toBe("");
  expect(await docker("ps", "-q", "--filter", `name=^${other}$`)).not.toBe("");
  await docker("rm", "-f", other);
}, 90_000);
