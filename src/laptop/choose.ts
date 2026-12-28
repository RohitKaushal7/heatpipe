import { lookup } from "node:dns/promises";
import type { Size } from "./cloud.ts";

/** The sizes offered: CPUs of one's own, which a test suite needs all the time. */
const OFFERED = ["c-4", "c-8", "c-16", "c-32"];
export const offered = (sizes: Size[], region: string): Size[] =>
  sizes.filter((s) => OFFERED.includes(s.slug) && s.regions.includes(region)).sort((a, b) => a.cpus - b.cpus);

/** 16 CPUs, or the most there is below that. */
export function suggestSize(sizes: Size[], region: string): Size {
  const all = sizes.filter((s) => s.regions.includes(region) && s.cpus <= 16);
  const best = offered(sizes, region).filter((s) => s.cpus <= 16);
  const found = best.at(-1) ?? all.sort((a, b) => a.cpus - b.cpus || b.price - a.price).at(-1);
  if (!found) throw new Error(`DigitalOcean offers this account no machine in ${region}.`);
  return found;
}

/** How long it takes to reach a region, by the one server of the cloud's that is there. Null if there is none, or it is silent. */
async function distance(region: string): Promise<number | null> {
  try {
    const { address } = await lookup(`${region}.digitaloceanspaces.com`); // (looking up the name isn't distance)
    let best: number | null = null;
    for (let i = 0; i < 2; i++) {
      const start = performance.now();
      const met = Promise.withResolvers<boolean>();
      const socket = await Promise.race([
        Bun.connect({
          ...{ hostname: address, port: 443 },
          socket: { open: () => met.resolve(true), data() {}, error: () => met.resolve(false) },
        }),
        Bun.sleep(2000).then(() => null),
      ]);
      const took = performance.now() - start;
      if (!socket || !(await met.promise)) return best;
      socket.end();
      best = Math.min(best ?? took, took);
    }
    return best;
  } catch {
    return null;
  }
}

/** The regions that sell `size`, the closest first; those whose distance can't be told come last. */
export async function nearest(
  regions: { slug: string; name: string }[],
  sells: (region: string) => boolean,
  measure: (region: string) => Promise<number | null> = distance,
): Promise<{ slug: string; name: string; ms: number | null }[]> {
  const all = await Promise.all(
    regions.filter((r) => sells(r.slug)).map(async (r) => ({ ...r, ms: await measure(r.slug) })),
  );
  return all.sort((a, b) => (a.ms ?? Number.POSITIVE_INFINITY) - (b.ms ?? Number.POSITIVE_INFINITY));
}
