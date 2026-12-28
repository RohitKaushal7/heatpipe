import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { run } from "../../src/shared/proc.ts";

const NAME = "heatpipe-test-machine";
const REPO = path.resolve(import.meta.dir, "../..");
const HOME = path.join(homedir(), ".cache", "heatpipe-test");

export type Machine = {
  host: string;
  sshConfig: string;
  /** A command on the machine as root, straight through Docker. */
  sh(cmd: string): Promise<string>;
};

/** One Ubuntu container with sshd, shared by every machine test and removed by `bun test:machine` at the end. It is made by
 * machine/setup.sh, as a real machine is. */
export async function startMachine(): Promise<Machine> {
  const key = path.join(HOME, "id");
  const sshConfig = path.join(HOME, "config");
  await mkdir(HOME, { recursive: true, mode: 0o700 });
  const sh = async (cmd: string) =>
    Buffer.from((await run(["docker", "exec", NAME, "bash", "-c", cmd])).stdout)
      .toString()
      .trimEnd();
  const up = await run(["docker", "inspect", "-f", "{{.State.Running}}", NAME], { allowFail: true });
  if (up.code !== 0) {
    if (!(await Bun.file(key).exists())) await run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]);
    await run(["docker", "build", "-q", "-t", NAME, "-f", path.join(REPO, "test/machine/Dockerfile"), REPO]);
    // /dev: a container can't get at the loop devices that mount a packed base otherwise.
    const args = ["--privileged", "-v", "/dev:/dev", "-v", "/var/lib/heatpipe", "-p", "127.0.0.1::22"];
    await run(["docker", "run", "-d", "--rm", "--name", NAME, "--hostname", "test-machine", ...args, NAME]);
    await sh(
      `install -d -m 700 /root/.ssh; echo '${(await Bun.file(`${key}.pub`).text()).trim()}' > /root/.ssh/authorized_keys`,
    );
  }
  const port = Buffer.from((await run(["docker", "port", NAME, "22"])).stdout)
    .toString()
    .trim()
    .split(":")
    .at(-1)!;
  await writeFile(
    sshConfig,
    `Host test-machine\n  HostName 127.0.0.1\n  Port ${port}\n  User root\n  IdentityFile ${key}\n  IdentitiesOnly yes\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n  LogLevel ERROR\n\nHost nowhere\n  HostName 192.0.2.1\n`,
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
