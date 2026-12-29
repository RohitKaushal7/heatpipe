import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { LinkLostError, openProject, type ProjectLink } from "../../src/laptop/link.ts";
import { setupVersion } from "../../src/laptop/settle.ts";
import { installRunner, openTunnel, type SshTarget, type Tunnel } from "../../src/laptop/tunnel.ts";
import { run } from "../../src/shared/proc.ts";
import { tempDir } from "../fixtures.ts";
import { addressOf, boxArgs, buildImages, docker, inside, READY, RUN, removeAll } from "./images.ts";

/** Test files that run side by side each get a machine of their own. */
const SHARED = `heatpipe-test-${RUN}-hand${process.env.JEST_WORKER_ID ?? "1"}`;
const HOME = path.join(homedir(), ".cache", "heatpipe-test");

export type Machine = SshTarget & {
  /** What the configuration calls it, and the SSH configuration that knows it by that. */
  host: string;
  sshConfig: string;
  /** A command on the machine as root, straight through Docker. */
  sh(cmd: string): Promise<string>;
};

/** A machine of somebody's own that heatpipe is on already. Shared by the test files of one process, unless a test asks for its own by a
 * name, and removed by `bun run test:machine` at the end. */
export async function startMachine(own?: string): Promise<Machine> {
  const NAME = own ? `${SHARED}-${own}` : SHARED;
  const key = path.join(HOME, `id-${NAME}`);
  const sshConfig = path.join(HOME, `config-${NAME}`);
  await mkdir(HOME, { recursive: true, mode: 0o700 });
  const sh = (cmd: string) => inside(NAME, cmd);
  const up = await run(["docker", "inspect", "-f", "{{.State.Running}}", NAME], { allowFail: true });
  if (Buffer.from(up.stdout).toString().trim() !== "true") {
    if (!(await Bun.file(key).exists())) await run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]);
    await buildImages();
    await removeAll(NAME);
    await docker("run", "-d", ...boxArgs(NAME), READY);
    await sh(
      `install -d -m 700 /root/.ssh; echo '${(await Bun.file(`${key}.pub`).text()).trim()}' > /root/.ssh/authorized_keys`,
    );
    for (let i = 0; i < 100 && !/running|degraded/.test(await sh("systemctl is-system-running 2>&1 || true")); i++)
      await Bun.sleep(50);
    await sh(
      `mkdir -p /etc/heatpipe; touch /etc/heatpipe/box /run/heatpipe-host.nft; sh /usr/local/lib/heatpipe/setup.sh; echo ${setupVersion} > /usr/local/lib/heatpipe/setup-version`,
    );
  }
  const address = await addressOf(NAME);
  await writeFile(
    sshConfig,
    `Host test-machine\n  HostName ${address}\n  User root\n  IdentityFile ${key}\n  IdentitiesOnly yes\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n  LogLevel ERROR\n\nHost nowhere\n  HostName 192.0.2.1\n`,
  );
  for (let i = 0; ; i++) {
    const r = await run(["ssh", "-F", sshConfig, "-o", "ConnectTimeout=2", "test-machine", "true"], {
      allowFail: true,
    });
    if (r.code === 0) break;
    if (i > 40) throw new Error(`the test machine never answered: ${r.stderr}`);
    await Bun.sleep(100);
  }
  const hostKey = await sh("cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub");
  return { host: "test-machine", sshConfig, sh, name: `hand-${NAME}`, address, hostKey, keyFile: key };
}

const tunnels = new Map<string, Promise<Tunnel>>();
/** The one tunnel to this machine that the tests of a process share, with the runner installed. */
export function tunnel(m: Machine): Promise<Tunnel> {
  const open = async () => {
    await installRunner(m);
    return openTunnel(m, path.join(await tempDir(), "s"));
  };
  if (!tunnels.has(m.sshConfig)) tunnels.set(m.sshConfig, open()); // (every test machine has the same name)
  return tunnels.get(m.sshConfig)!;
}
/** Talks to the runner about a project. A runner that is just starting again is waited for. */
export async function link(m: Machine, project: { key: string; name: string }): Promise<ProjectLink> {
  const { socket } = await tunnel(m);
  for (let i = 0; ; i++) {
    try {
      return await openProject(socket, project);
    } catch (e) {
      if (!(e instanceof LinkLostError) || i > 50) throw e;
      await Bun.sleep(100);
    }
  }
}
export const newProject = () => ({ key: `t-${crypto.randomUUID().slice(0, 8)}`, name: "app" });
