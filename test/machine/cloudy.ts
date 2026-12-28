import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { type DropletHost, type FakeCloud, fakeCloud } from "../cloud/fake.ts";
import { UBUNTU_READY } from "./droplets.ts";
import { closeLaptops, laptop, repo } from "./laptop.ts";

const fakes: FakeCloud[] = [];
export async function closeCloudy(): Promise<void> {
  await closeLaptops();
  for (const f of fakes.splice(0)) f.stop();
}

const CONFIG = `[accounts.work]\ncloud = "digitalocean"\nregion = "blr1"\nsize = "c-16"\nowners = ["acme"]\n`;
export type Cloudy = Awaited<ReturnType<typeof cloudy>>;
/** A laptop with an account at a fake cloud whose machines are containers. `more` goes into the account's configuration. */
export async function cloudy(
  host: DropletHost,
  o: {
    times?: Record<string, number>;
    /** What its machines go by, where a test needs them to be shorter too. */
    machineTimes?: Record<string, number>;
    more?: string;
    /** False: the cloud refuses to make images, which spares a test that isn't about them the time it takes. */
    saves?: boolean;
    image?: string;
    token?: string;
    env?: Record<string, string>;
  } = {},
) {
  const { machineTimes } = o;
  const fake = fakeCloud({
    host: machineTimes ? { ...host, create: (c) => host.create({ ...c, times: machineTimes }) } : host,
  });
  fakes.push(fake);
  if (o.saves === false) fake.next.noImages = true;
  const env = { HEATPIPE_DO_API: fake.url, HEATPIPE_PLAIN_IMAGE: o.image ?? UBUNTU_READY, ...o.env };
  const l = await laptop({ config: CONFIG + (o.more ?? ""), times: o.times, env });
  await mkdir(path.join(l.state, "tokens"), { mode: 0o700 });
  if (o.token !== "") await writeFile(path.join(l.state, "tokens", "work"), o.token ?? fake.token, { mode: 0o600 });
  return { fake, l, dir: await repo(), names: () => [...fake.machines.values()].map((m) => m.name) };
}
