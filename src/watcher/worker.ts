// heatpipe's watcher: a Cloudflare Worker that deletes the machines one laptop left behind. It uses nothing from the rest of
// heatpipe, because it is deployed as this one file.

export type Env = {
  /** May read and delete droplets, and nothing else. */
  DO_TOKEN: string;
  /** What the laptop proves itself with when it asks how things are. */
  KEY: string;
  /** The laptop's own tag, as heatpipe-1a2b3c4d. */
  TAG: string;
  API?: string;
  /** In ms. */
  LOOK_AGAIN?: number;
};
type Machine = {
  id: string;
  name: string;
  tags: string[];
  status: string;
  createdAt: number;
  /** When something was last done to it in the cloud. Null if that isn't known. */
  lastActionAt: number | null;
};

const DAY = 24 * 3_600_000;
/** One that is off may be in the middle of being saved, or about to be deleted by the laptop. */
const LEAVE_ALONE = 10 * 60_000;
/** Before one is saved it switches itself off, and the laptop asks for the saving a second or two later. */
const LOOK_AGAIN = 30_000;
const isOurs = (m: Pick<Machine, "name" | "tags">, tag: string) =>
  /^heatpipe-[a-z0-9]{8}$/.test(tag) && m.tags.includes(tag) && /^heatpipe-[a-z]{6}$/.test(m.name);

/** The ids of the machines that have to go: this laptop's, switched off or over a day old. */
export function toDelete(machines: Machine[], tag: string, now: number): string[] {
  const isLeft = (m: Machine) =>
    now - m.createdAt >= DAY || (m.status === "off" && m.lastActionAt !== null && now - m.lastActionAt >= LEAVE_ALONE);
  return machines.filter((m) => isOurs(m, tag) && isLeft(m)).map((m) => m.id);
}

type Droplet = { id: number; name: string; tags: string[]; status: string; created_at: string };
type Action = { started_at: string | null; completed_at: string | null };

function cloud(env: Env) {
  const ask = async (method: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${env.API ?? "https://api.digitalocean.com"}${path}`, {
      method,
      headers: { Authorization: `Bearer ${env.DO_TOKEN}` },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (res.status === 204 ? {} : await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok && res.status !== 404)
      throw new Error(`DigitalOcean says to ${method} ${path.split("?")[0]}: ${body.message ?? res.status}`);
    return { status: res.status, body };
  };
  return {
    async machines(): Promise<Droplet[]> {
      const all: Droplet[] = [];
      for (let page = 1; ; page++) {
        const { body } = await ask(
          "GET",
          `/v2/droplets?tag_name=${encodeURIComponent(env.TAG)}&per_page=200&page=${page}`,
        );
        const some = body.droplets as Droplet[] | undefined;
        if (!some) throw new Error("DigitalOcean's answer has no droplets");
        all.push(...some.filter((d) => isOurs(d, env.TAG)));
        if (!(body.links as { pages?: { next?: string } } | undefined)?.pages?.next) return all;
      }
    },
    /** One that goes on at this moment counts as now. */
    async lastActionAt(id: number, now: number): Promise<number | null> {
      const { body } = await ask("GET", `/v2/droplets/${id}/actions?per_page=20`);
      const all = (body.actions as Action[] | undefined) ?? [];
      const times = all.map((a) => (a.completed_at ? Date.parse(a.completed_at) : now));
      return times.length > 0 ? Math.max(...times) : null;
    },
    remove: (id: string) => ask("DELETE", `/v2/droplets/${id}`),
  };
}

/** Compares without telling by the time it takes how much was right. */
async function isKey(given: string, key: string): Promise<boolean> {
  if (key.length < 32) return false;
  const hash = async (text: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([hash(given), hash(key)]);
  return a.reduce((differs, x, i) => differs | (x ^ b[i]!), 0) === 0;
}

export default {
  async scheduled(event: { scheduledTime: number }, env: Env): Promise<void> {
    const c = cloud(env);
    const look = async (now: number): Promise<{ id: string; name: string }[]> => {
      const machines = await Promise.all(
        (await c.machines()).map(async (d): Promise<Machine> => {
          const lastActionAt = d.status === "off" ? await c.lastActionAt(d.id, now).catch(() => null) : null;
          return {
            id: `${d.id}`,
            name: d.name,
            tags: d.tags,
            status: d.status,
            createdAt: Date.parse(d.created_at),
            lastActionAt,
          };
        }),
      );
      const ids = toDelete(machines, env.TAG, now);
      return machines.filter((m) => ids.includes(m.id));
    };
    const first = await look(event.scheduledTime);
    if (first.length === 0) return;
    const wait = env.LOOK_AGAIN ?? LOOK_AGAIN;
    await new Promise((done) => setTimeout(done, wait));
    const still = (await look(event.scheduledTime + wait)).filter((m) => first.some((f) => f.id === m.id));
    const failed: string[] = [];
    for (const { id, name } of still)
      await c.remove(id).then(
        () => console.log(`deleted ${name}`),
        (e) => failed.push(`${name}: ${(e as Error).message}`),
      );
    if (failed.length > 0) throw new Error(failed.join("; "));
  },

  /** Says whether its token still works. To anybody without the key there is nothing here. */
  async fetch(req: Request, env: Env): Promise<Response> {
    if (!(await isKey(req.headers.get("x-heatpipe-key") ?? "", env.KEY))) return new Response(null, { status: 404 });
    try {
      const c = cloud(env);
      const machines = await c.machines();
      await c.remove("0"); // (there is none with that number, so this only asks whether it may)
      return Response.json({ ok: true, machines: machines.length });
    } catch (e) {
      return Response.json({ ok: false, message: (e as Error).message });
    }
  },
};
