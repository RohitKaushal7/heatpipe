import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ownKey } from "../../src/laptop/make.ts";
import { installRunner, openTunnel, type SshTarget } from "../../src/laptop/tunnel.ts";
import { fresh } from "../../src/laptop/userdata.ts";
import { run } from "../../src/shared/proc.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { tempDir } from "../fixtures.ts";
import type { Meta } from "./cloud.ts";
import { addressOf, buildImages, docker, inside, machineArgs, PLAIN, READY, RUN, removeAll } from "./images.ts";

/** The cloud's plain Ubuntu, and the same with machine/setup.sh already run, which saves a test half a minute. */
export const UBUNTU = "ubuntu-24-04-x64";
export const UBUNTU_READY = "ubuntu-ready";

const timesUnit = (times: Record<string, number>) =>
  `[Service]\nEnvironment='HEATPIPE_TIMES=${JSON.stringify(times)}'\n`;
let ids = 0;
/** Containers as a cloud's machines: they get their name, tags, key and user data as from a cloud, can be switched off and
 * still be there, and be saved with everything on them. */
export async function dockerDroplets(): Promise<DropletHost> {
  await buildImages();
  const mine = `heatpipe-test-${RUN}-${process.pid}`;
  const box = (name: string) => `${mine}-d-${name}`;
  const saved = (name: string) => `${mine}-i-${name}`;
  const copy = (from: string, to: string) =>
    docker("run", "--rm", "-v", `${from}:/a:ro`, "-v", `${to}:/b`, PLAIN, "cp", "-a", "/a/.", "/b/");
  return {
    async create(o) {
      const name = box(o.name);
      const image = o.image === UBUNTU ? PLAIN : o.image === UBUNTU_READY ? READY : saved(o.image);
      if (image === saved(o.image)) {
        await docker("volume", "create", name);
        await copy(saved(o.image), name);
      }
      await docker("create", ...machineArgs(name), image);
      const meta: Meta = {
        id: `${process.pid}-${++ids}`,
        name: o.name,
        tags: o.tags,
        key: o.key,
        userData: o.userData,
        cloud: o.cloud,
      };
      const file = path.join(await tempDir(), "meta.json");
      await writeFile(file, JSON.stringify(meta));
      await docker("cp", file, `${name}:/etc/heatpipe-test/meta.json`);
      if (o.times) {
        const dir = path.join(await tempDir(), "heatpipe-runner.service.d");
        await mkdir(dir);
        await writeFile(path.join(dir, "times.conf"), timesUnit(o.times));
        await docker("cp", dir, `${name}:/etc/systemd/system/`);
      }
      await docker("start", name);
      return { address: await addressOf(name) };
    },
    async status(name) {
      return (await docker("inspect", "-f", "{{.State.Status}}", box(name))) === "running" ? "active" : "off";
    },
    off: async (name) => void (await run(["docker", "kill", box(name)], { allowFail: true })),
    async save(name, as) {
      await docker("commit", box(name), saved(as));
      await docker("volume", "create", saved(as));
      await copy(box(name), saved(as));
    },
    async remove(name) {
      await docker("rm", "-f", box(name));
      // (Docker may hold on to it for a moment, with everything else going on)
      for (let i = 0; ; i++) {
        const r = await run(["docker", "volume", "rm", "-f", box(name)], { allowFail: true });
        if (r.code === 0) break;
        if (i > 50) throw new Error(`${box(name)} can't be removed: ${r.stderr}`);
        await Bun.sleep(100);
      }
    },
    removeAll: () => removeAll(mine),
    sh: (name, cmd) => inside(box(name), cmd),
  };
}

export const TAGS = ["heatpipe", "heatpipe-12345678"];
let names = 0;
let key: Promise<{ file: string; public: string }> | null = null;
export const testKey = () => {
  key ??= tempDir().then(ownKey);
  return key;
};

type Kind = { name?: string; tags?: string[]; image?: string; cloud?: "oracle" };
/** A machine as heatpipe gets one from the cloud, started and reachable. */
export async function droplet(host: DropletHost, o: Kind = {}) {
  const n = names++;
  const name = o.name ?? `heatpipe-test${String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26))}`;
  const [{ hostKey, userData }, ssh] = await Promise.all([fresh(), testKey()]);
  const image = o.image ?? UBUNTU_READY;
  const about = { name, tags: o.tags ?? TAGS, image, userData, key: ssh.public, cloud: o.cloud };
  const { address } = await host.create(about);
  const sh = (cmd: string) => host.sh(name, cmd);
  for (let i = 0; ; i++) {
    // (the metadata too: at Oracle it makes a certificate before it answers)
    const meta = "curl -s -m 1 -o /dev/null http://169.254.169.254/; echo $?";
    const state = await sh(`systemctl is-system-running; systemctl is-active heatpipe-test-cloud ssh; ${meta}`).catch(
      () => "",
    );
    if (/^(running|degraded)\nactive\nactive\n0$/.test(state)) break;
    if (i > 100) throw new Error(`the machine didn't start: ${state}`);
    await Bun.sleep(100);
  }
  const target: SshTarget = { name, address, hostKey, keyFile: ssh.file };
  return {
    ...{ name, address, hostKey, target, sh },
    code: async (cmd: string) => Number(await sh(`${cmd} >/dev/null 2>&1; echo $?`)),
    isOff: async (within = 5000) => {
      for (const until = Date.now() + within; Date.now() < until; await Bun.sleep(50))
        if ((await host.status(name)) === "off") return true;
      return false;
    },
    /** With the runner on it, and its clock running as `times` says. */
    async tunnel(times: Record<string, number> = {}) {
      const dir = "/etc/systemd/system/heatpipe-runner.service.d";
      await sh(`mkdir -p ${dir}; cat > ${dir}/times.conf <<'EOF'\n${timesUnit(times)}EOF\nsystemctl daemon-reload`);
      await installRunner(target);
      return openTunnel(target, path.join(await tempDir(), "s"));
    },
  };
}
