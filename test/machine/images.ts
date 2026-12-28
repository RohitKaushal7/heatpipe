import path from "node:path";
import { run } from "../../src/shared/proc.ts";

const REPO = path.resolve(import.meta.dir, "../..");
/** In the name of everything a test run makes, so that it can be cleaned up and two runs don't meet. */
export const RUN = process.env.HEATPIPE_TEST_RUN ?? "0";
export const PLAIN = "heatpipe-test-plain";
export const READY = "heatpipe-test-ready";
export const docker = async (...args: string[]) =>
  Buffer.from((await run(["docker", ...args])).stdout)
    .toString()
    .trim();

/** Builds both test images, from Docker's cache unless something in machine/ or test/machine/ changed. One process at a time. */
export async function buildImages(): Promise<void> {
  const file = path.join(REPO, "test/machine/Dockerfile");
  const build = (target: string, tag: string) =>
    run([
      "flock",
      "/tmp/heatpipe-test-images.lock",
      "docker",
      "build",
      "-q",
      "--target",
      target,
      "-t",
      tag,
      "-f",
      file,
      REPO,
    ]);
  await build("plain", PLAIN);
  await build("ready", READY);
}

/** A machine to start: a container with systemd as its first process, so that it can be switched off, and with its data in a
 * volume, because layers can't be mounted on a container's own file system. */
export const machineArgs = (name: string) => [
  ...["--name", name, "--privileged", "--tmpfs", "/run", "--tmpfs", "/run/lock"],
  ...["-v", "/dev:/dev", "-v", `${name}:/var/lib/heatpipe`],
];
/** The container's own address, which the laptop can reach directly on Linux. */
export const addressOf = (name: string) =>
  docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name);
export const inside = (name: string, cmd: string) => docker("exec", name, "bash", "-c", cmd);

/** Removes every container, volume and saved image of these tests whose name starts so. */
export async function removeAll(prefix: string): Promise<void> {
  const list = async (...args: string[]) => (await docker(...args)).split("\n").filter((n) => n.startsWith(prefix));
  const containers = await list("ps", "-a", "--format", "{{.Names}}");
  // (one that a test is still removing says so, and is gone in a moment)
  for (let i = 0; containers.length > 0; i++) {
    const r = await run(["docker", "rm", "-f", ...containers], { allowFail: true });
    if (r.code === 0) break;
    if (i > 50) throw new Error(`these tests' containers can't be removed: ${r.stderr}`);
    await Bun.sleep(100);
  }
  const volumes = await list("volume", "ls", "-q");
  if (volumes.length > 0) await docker("volume", "rm", "-f", ...volumes); // (-f: one may be gone by now)
  const images = await list("image", "ls", "--format", "{{.Repository}}");
  if (images.length > 0) await docker("image", "rm", "-f", ...images);
}
