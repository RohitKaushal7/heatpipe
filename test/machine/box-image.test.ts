import { afterAll, expect, test } from "bun:test";
import { makeBox, makeImage } from "../../src/laptop/box.ts";
import { desk, onDesk } from "./box.ts";
import { docker, RUN } from "./images.ts";
import { closeLaptops, laptop, repo } from "./laptop.ts";

afterAll(closeLaptops);

const containers = async () =>
  (await docker("ps", "-aq", "--no-trunc", "--filter", "label=dev.heatpipe=box")).split("\n").sort();

// The other tests bring an image of their own. This one has the image that people get made, which stays on this laptop until what goes into it
// changes, as the tests' own images do.
test("the image heatpipe makes from plain Ubuntu works, and making it leaves nothing else behind", async () => {
  const d = await desk("image");
  const { HEATPIPE_BOX_IMAGE: _, ...env } = d.env;
  delete process.env.HEATPIPE_BOX_IMAGE;
  const before = await containers();
  const said: string[] = [];
  await makeBox(d.account, { memory: 1024 ** 3, cpus: 2 }, (what) => said.push(what));
  expect(said).toEqual(["image", "container"]);
  const now = (await containers()).filter((id) => !before.includes(id));
  expect(now.filter(Boolean)).toEqual([await d.inspect("{{.Id}}")]);

  // (what setup.sh downloads, which the other tests' image has already)
  const downloads = `docker run --rm --entrypoint tar ${d.env.HEATPIPE_BOX_IMAGE} -c /var/cache/heatpipe | docker exec -i ${d.name} tar -x -C /`;
  expect(Bun.spawnSync(["sh", "-c", downloads]).exitCode).toBe(0);

  const l = await laptop({ config: onDesk(), env: { ...env, HEATPIPE_BOX_IMAGE: "" } });
  const dir = await repo();
  const r = await l.heatpipe(dir, ["run", "--", "sh", "-c", "cat a.txt; id -un; nproc"]);
  const told = "heatpipe: setting up heatpipe on desk, which takes a minute or two\n";
  expect([r.code, r.stdout, r.stderr]).toEqual([0, "a\nhp\n2\n", told]);
  const units =
    "systemctl is-active heatpipe-runner heatpipe-firewall; systemctl is-active ssh.service; ss -Hltn | wc -l; true";
  expect(await d.sh(units)).toBe("active\nactive\ninactive\n0");
  // Told to stop, it goes in its own way and doesn't have to be killed.
  const start = performance.now();
  await docker("stop", "-t", "20", d.name);
  expect(performance.now() - start).toBeLessThan(15_000);
}, 280_000);

test("what the image is made from goes again, unless it was there before", async () => {
  const d = await desk("small");
  const [from, image] = ["busybox:1.36.1-musl", `heatpipe-test-${RUN}-small`];
  const has = async (name: string) => (await docker("image", "ls", "-q", name)) !== "";
  expect(await has(from)).toBe(false); // (nothing else on this laptop uses it, or this says nothing)
  const before = await containers();
  await makeImage(d.account, { image, from, prepare: "echo made > /made" });
  expect([await has(from), await has(image)]).toEqual([false, true]);
  expect(await docker("run", "--rm", "--entrypoint", "cat", image, "/made")).toBe("made");

  await docker("pull", "-q", from);
  await makeImage(d.account, { image: `${image}2`, from, prepare: "true" });
  expect(await has(from)).toBe(true);
  await docker("image", "rm", from);

  // One that can't be made says why, and leaves nothing.
  const broken = makeImage(d.account, { image: `${image}3`, from, prepare: "echo no network here; exit 3" });
  await expect(broken).rejects.toThrow("no network here");
  expect([await has(from), await has(`${image}3`), await containers()]).toEqual([false, false, before]);
}, 120_000);
