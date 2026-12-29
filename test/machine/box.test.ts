import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { lookAtBox, lookAtHost, makeBox, removeBox } from "../../src/laptop/box.ts";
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
  expect(r.stderr).toContain("the memory ran out on the machine, which has 1 GB");
  expect(r.stderr).toContain("memory in the account's settings");
  expect(await other.end()).toMatchObject({ code: 0, stdout: "ready\ndone\n" });
}, 90_000);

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

test("only heatpipe's own container is ever removed, by its id and its label", async () => {
  const id = await d.inspect("{{.Id}}");
  const other = `heatpipe-test-${RUN}-box-other`;
  const theirs = await docker("run", "-d", "--name", other, "--entrypoint", "sleep", d.env.HEATPIPE_BOX_IMAGE, "300");
  await expect(removeBox(d.account, theirs)).rejects.toThrow("isn't heatpipe's");
  await expect(removeBox(d.account, "0".repeat(64))).rejects.toThrow("isn't there any more");
  await expect(removeBox(d.account, d.name)).rejects.toThrow("can't be a container");
  await expect(removeBox(d.account, id.slice(0, 12))).rejects.toThrow("can't be a container");
  expect(await docker("ps", "-q", "--filter", `name=^${other}$`)).not.toBe("");
  // Somebody else's container that has the name: it isn't used, entered or changed either.
  process.env.HEATPIPE_BOX = other;
  try {
    await expect(lookAtBox(d.account, "ssh-ed25519 AAAA me")).rejects.toThrow("heatpipe didn't make");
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
