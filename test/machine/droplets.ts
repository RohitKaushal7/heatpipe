import { writeFile } from "node:fs/promises";
import path from "node:path";
import { run } from "../../src/shared/proc.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { tempDir } from "../fixtures.ts";
import type { Meta } from "./cloud.ts";
import { addressOf, buildImages, docker, inside, machineArgs, PLAIN, READY, RUN, removeAll } from "./images.ts";

/** The cloud's plain Ubuntu, and the same with machine/setup.sh already run, which saves a test half a minute. */
export const UBUNTU = "ubuntu-24-04-x64";
export const UBUNTU_READY = "ubuntu-ready";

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
      };
      const file = path.join(await tempDir(), "meta.json");
      await writeFile(file, JSON.stringify(meta));
      await docker("cp", file, `${name}:/etc/heatpipe-test/meta.json`);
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
      await docker("volume", "rm", box(name));
    },
    removeAll: () => removeAll(mine),
    sh: (name, cmd) => inside(box(name), cmd),
  };
}
