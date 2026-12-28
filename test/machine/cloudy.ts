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
    /** Instead of an account that is set up already. */
    config?: string;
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
  const l = await laptop({ config: o.config ?? CONFIG + (o.more ?? ""), times: o.times, env });
  await mkdir(path.join(l.state, "tokens"), { mode: 0o700 });
  if (o.token !== "") await writeFile(path.join(l.state, "tokens", "work"), o.token ?? fake.token, { mode: 0o600 });
  const names = () => [...fake.machines.values()].map((m) => m.name);
  const calls: string[] = [];
  fake.hooks.after = (call) => void calls.push(`${new Date().toISOString()} ${call}`);
  /** Resolves once no machine is left. What took long, or never came to an end, says what the daemon was doing. */
  const goes = async (within = 60_000) => {
    const start = performance.now();
    while (names().length > 0 && performance.now() - start < within) await Bun.sleep(50);
    const took = performance.now() - start;
    if (names().length === 0 && took < 25_000) return;
    const log = await Bun.file(path.join(l.state, "daemon.log")).text();
    const what = `after ${Math.round(took)} ms:\n${log}\n${calls.slice(-40).join("\n")}`;
    if (names().length > 0) throw new Error(`${names().join(", ")} is still there ${what}`);
    console.log(`(a machine went only ${what})`);
  };
  return { fake, l, dir: await repo(), names, goes };
}
