import { existsSync } from "node:fs";
import path from "node:path";
import { RIGHTS } from "../../src/laptop/box.ts";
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

/** What a machine must never reach of the laptop's /dev, which it has for the loop devices. A systemd that starts takes
 * /dev/console for its own and resets the keyboard of the terminal behind it. That is the one the laptop's desktop runs on: from then
 * on a Ctrl+C in any window also ended the whole session. */
const HIDDEN = ["console", ...Array.from({ length: 64 }, (_, i) => `tty${i}`), "watchdog", "watchdog0", "vcs", "vcsa"];
/** A machine to start: a container with systemd as its first process, so that it can be switched off, and with its data in a
 * volume, because layers can't be mounted on a container's own file system. */
export const machineArgs = (name: string) => [
  ...["--name", name, "--privileged", "--tmpfs", "/run", "--tmpfs", "/run/lock"],
  ...["-v", "/dev:/dev", "-v", `${name}:/var/lib/heatpipe`],
  ...HIDDEN.filter((d) => existsSync(`/dev/${d}`)).flatMap((d) => ["-v", `/dev/null:/dev/${d}`]),
];
/** The same for one on a machine of somebody's own, with the rights heatpipe gives those and nothing. */
export const boxArgs = (name: string) => [
  ...["--name", name, "--tmpfs", "/run", "--tmpfs", "/run/lock", "-v", `${name}:/var/lib/heatpipe`, ...RIGHTS],
];
/** The container's own address, which the laptop can reach directly on Linux. */
export const addressOf = (name: string) =>
  docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name);
export const inside = (name: string, cmd: string) => docker("exec", name, "bash", "-c", cmd);

/** Removes every container, volume and saved image of these tests whose name starts so. */
export async function removeAll(prefix: string): Promise<void> {
  const list = async (...args: string[]) => (await docker(...args)).split("\n").filter((n) => n.startsWith(prefix));
  /** Tries again for a while: a test may be removing the same just now, or a machine's disk may still be being copied. */
  const remove = async (what: string[], names: string[]) => {
    for (let i = 0; names.length > 0; i++) {
      const r = await run(["docker", ...what, "-f", ...names], { allowFail: true });
      if (r.code === 0) return;
      if (i > 100) throw new Error(`what these tests made can't be removed: ${r.stderr}`);
      await Bun.sleep(100);
    }
  };
  await remove(["rm"], await list("ps", "-a", "--format", "{{.Names}}"));
  await remove(["volume", "rm"], await list("volume", "ls", "-q"));
  const images = await list("image", "ls", "--format", "{{.Repository}}");
  if (images.length > 0) await docker("image", "rm", "-f", ...images);
}
