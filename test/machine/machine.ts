import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { run } from "../../src/shared/proc.ts";
import { addressOf, buildImages, docker, inside, machineArgs, READY, RUN, removeAll } from "./images.ts";

/** Test files that run side by side each get a machine of their own. */
const NAME = `heatpipe-test-${RUN}-hand${process.env.JEST_WORKER_ID ?? "1"}`;
const HOME = path.join(homedir(), ".cache", "heatpipe-test");

export type Machine = {
  host: string;
  sshConfig: string;
  /** A command on the machine as root, straight through Docker. */
  sh(cmd: string): Promise<string>;
};

/** A machine as someone makes one by hand: Ubuntu with sshd, and machine/setup.sh run on it. Shared by the test files of one
 * process, and removed by `bun run test:machine` at the end. */
export async function startMachine(): Promise<Machine> {
  const key = path.join(HOME, `id-${NAME}`);
  const sshConfig = path.join(HOME, `config-${NAME}`);
  await mkdir(HOME, { recursive: true, mode: 0o700 });
  const sh = (cmd: string) => inside(NAME, cmd);
  const up = await run(["docker", "inspect", "-f", "{{.State.Running}}", NAME], { allowFail: true });
  if (Buffer.from(up.stdout).toString().trim() !== "true") {
    if (!(await Bun.file(key).exists())) await run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]);
    await buildImages();
    await removeAll(NAME);
    await docker("run", "-d", ...machineArgs(NAME), READY);
    await sh(
      `install -d -m 700 /root/.ssh; echo '${(await Bun.file(`${key}.pub`).text()).trim()}' > /root/.ssh/authorized_keys`,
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
  return { host: "test-machine", sshConfig, sh };
}
