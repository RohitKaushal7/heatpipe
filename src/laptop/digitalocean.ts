import { type Cloud, type CloudMachine, CloudRefused, CloudUnreachable, TITLES } from "./cloud.ts";

const API = "https://api.digitalocean.com";
const TRIES = 4;
const TIMEOUT = 15_000;
/** The sizes with CPUs of their own. */
const OFFERED = ["c-4", "c-8", "c-16", "c-32"];

type Json = Record<string, unknown>;
type Droplet = {
  id: number;
  name: string;
  tags: string[];
  status: CloudMachine["status"];
  size_slug: string;
  region: { slug: string };
  created_at: string;
  networks: { v4: { ip_address: string; type: string }[] };
};

/** DigitalOcean's API, v2. `pause` is how long it waits before asking again, growing each time. */
export function digitalOcean(token: string, o: { api?: string; pause?: number } = {}): Cloud {
  const api = o.api ?? (process.env.HEATPIPE_DO_API || API);
  const pause = o.pause ?? 500;
  const clean = (text: string) => text.replaceAll(token, "(token)");
  const unreachable = (why: string) => new CloudUnreachable(clean(`DigitalOcean can't be reached: ${why}`));

  /** One question. Null when DigitalOcean itself says there is no such thing. */
  async function once(method: string, path: string, body?: Json): Promise<Json | null> {
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${api}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
        redirect: "manual", // (a login page sends elsewhere; DigitalOcean doesn't)
        signal: AbortSignal.timeout(TIMEOUT),
      });
      text = await res.text();
    } catch (e) {
      throw unreachable((e as Error).message);
    }
    if (res.status === 204) return {};
    let said: Json | null = null;
    try {
      said = JSON.parse(text);
    } catch {}
    if (!said || typeof said !== "object") throw unreachable(`something else answered (${res.status}, not JSON)`);
    if (res.ok) return said;
    if (typeof said.id !== "string" || typeof said.message !== "string" || res.status >= 500 || res.status < 400)
      throw unreachable(`it answered ${res.status}`);
    if (res.status === 404 && said.id === "not_found") return null;
    const hint = res.status === 401 ? ". It no longer accepts this token. Run heatpipe init for a new one." : "";
    throw new CloudRefused(clean(`DigitalOcean says: ${said.message}${hint}`), res.status);
  }

  async function ask(method: string, path: string, body?: Json): Promise<Json | null> {
    for (let tries = 1; ; tries++) {
      try {
        return await once(method, path, body);
      } catch (e) {
        const again = e instanceof CloudUnreachable || (e instanceof CloudRefused && e.status === 429);
        if (!again || tries === TRIES) throw e;
        await Bun.sleep(pause * 2 ** (tries - 1));
      }
    }
  }
  /** An answer that has to hold `key`: a stranger's JSON isn't DigitalOcean's either. */
  function part<T>(answer: Json | null, key: string): T {
    if (!answer) throw new CloudRefused("DigitalOcean says that this doesn't exist", 404);
    if (answer[key] === undefined || answer[key] === null) throw unreachable(`its answer has no "${key}"`);
    return answer[key] as T;
  }
  async function all<T>(path: string, key: string): Promise<T[]> {
    const found: T[] = [];
    let next: string | null = `${path}${path.includes("?") ? "&" : "?"}per_page=200`;
    while (next) {
      const answer = await ask("GET", next);
      found.push(...part<T[]>(answer, key));
      const link = (answer!.links as { pages?: { next?: string } } | undefined)?.pages?.next;
      next = link ? new URL(link).pathname + new URL(link).search : null; // (never to another host than we asked)
    }
    return found;
  }
  const machine = (d: Droplet): CloudMachine => ({
    id: `${d.id}`,
    name: d.name,
    tags: d.tags,
    status: d.status,
    address: d.networks.v4.find((n) => n.type === "public")?.ip_address ?? null,
    size: d.size_slug,
    region: d.region.slug,
    createdAt: Date.parse(d.created_at),
  });
  const act = async (id: string, body: Json) =>
    void part(await ask("POST", `/v2/droplets/${encodeURIComponent(id)}/actions`, body), "action");

  /** Every permission heatpipe needs, and a call that needs it but can do nothing: there is no thing with the number 0, and an
   * empty order makes none. A token that lacks the permission gets a 403 before anything else is looked at. */
  const NEEDS: [string, string, string, Json?][] = [
    ["droplet:delete", "DELETE", "/v2/droplets/0"],
    ["image:delete, snapshot:delete", "DELETE", "/v2/images/0"],
    ["droplet:create", "POST", "/v2/droplets", {}],
    ["droplet:update", "POST", "/v2/droplets/0/actions", {}],
    ["droplet:read", "GET", "/v2/droplets?per_page=1"],
    ["image:read, snapshot:read", "GET", "/v2/images?private=true&per_page=1"],
    ["tag:create", "POST", "/v2/tags", {}],
    ["tag:read", "GET", "/v2/tags?per_page=1"],
    ["ssh_key:create", "POST", "/v2/account/keys", {}],
    ["ssh_key:read", "GET", "/v2/account/keys?per_page=1"],
    ["account:read", "GET", "/v2/account"],
    ["regions:read", "GET", "/v2/regions?per_page=1"],
    ["sizes:read", "GET", "/v2/sizes?per_page=1"],
  ];

  return {
    title: TITLES.digitalocean,
    seesOff: true,
    keeps: 2,
    room: async () => {},
    idleDisks: async () => [],
    removeDisk: async () => {},
    near: (region) => `${region}.digitaloceanspaces.com`,
    page: (id) => `https://cloud.digitalocean.com/droplets/${id}`,
    plain: async () => "ubuntu-24-04-x64",
    async missing() {
      const lacks = await Promise.all(
        NEEDS.map(async ([what, method, path, body]) => {
          try {
            await ask(method, path, body);
          } catch (e) {
            if (e instanceof CloudRefused && e.status === 403) return [what];
            // It got as far as looking at what was asked, so it may. Any other answer says nothing.
            if (!(e instanceof CloudRefused && (e.status === 404 || e.status === 422))) throw e;
          }
          return [];
        }),
      );
      return lacks.flat();
    },
    async account() {
      type A = { droplet_limit: number; uuid?: string; team?: { name: string; uuid: string } };
      const a = part<A>(await ask("GET", "/v2/account"), "account");
      return { id: a.team?.uuid ?? a.uuid ?? "", team: a.team?.name ?? "your account", machines: a.droplet_limit };
    },
    async hasTag(name) {
      return (await ask("GET", `/v2/tags/${encodeURIComponent(name)}`)) !== null;
    },
    async addTag(name) {
      if (await this.hasTag(name)) return;
      part(await ask("POST", "/v2/tags", { name }), "tag");
    },
    async sizes() {
      type S = {
        slug: string;
        vcpus: number;
        memory: number;
        disk: number;
        price_hourly: number;
        regions: string[];
        available: boolean;
      };
      const sizes = await all<S>("/v2/sizes", "sizes");
      return sizes
        .filter((s) => s.available)
        .map(({ slug, vcpus, memory, disk, price_hourly, regions }) => ({
          slug,
          cpus: vcpus,
          memory,
          disk,
          price: price_hourly,
          regions,
          isOffered: OFFERED.includes(slug),
        }));
    },
    async regions() {
      const regions = await all<{ slug: string; name: string; available: boolean }>("/v2/regions", "regions");
      return regions.filter((r) => r.available).map(({ slug, name }) => ({ slug, name }));
    },
    async addKey(name, publicKey) {
      type Key = { id: number; public_key: string };
      const same = (k: Key) => k.public_key.split(" ")[1] === publicKey.split(" ")[1];
      const there = (await all<Key>("/v2/account/keys", "ssh_keys")).find(same);
      if (there) return `${there.id}`;
      return `${part<Key>(await ask("POST", "/v2/account/keys", { name, public_key: publicKey }), "ssh_key").id}`;
    },
    async create(m) {
      const body = {
        name: m.name,
        region: m.region,
        size: m.size,
        image: /^\d+$/.test(m.image) ? Number(m.image) : m.image,
        ssh_keys: m.keys.map(Number),
        tags: m.tags,
        user_data: m.userData,
        with_droplet_agent: false,
        monitoring: false,
        backups: false,
        ipv6: false,
      };
      // Once: asked again after a lost answer, it would make a second machine.
      return `${part<{ id: number }>(await once("POST", "/v2/droplets", body), "droplet").id}`;
    },
    async get(id) {
      const answer = await ask("GET", `/v2/droplets/${encodeURIComponent(id)}`);
      return answer && machine(part(answer, "droplet"));
    },
    async list(tag) {
      return (await all<Droplet>(`/v2/droplets?tag_name=${encodeURIComponent(tag)}`, "droplets")).map(machine);
    },
    async remove(id) {
      await ask("DELETE", `/v2/droplets/${encodeURIComponent(id)}`);
    },
    off: (id) => act(id, { type: "power_off" }),
    async save(id, name) {
      // Once: asked again after a lost answer, it is refused because of the first, which would look as if there was none.
      const path = `/v2/droplets/${encodeURIComponent(id)}/actions`;
      part(await once("POST", path, { type: "snapshot", name }), "action");
    },
    async images() {
      type I = {
        id: number;
        name: string;
        size_gigabytes: number;
        min_disk_size: number;
        regions: string[];
        status: string;
      };
      return (await all<I>("/v2/images?private=true", "images")).map((i) => ({
        id: `${i.id}`,
        name: i.name,
        bytes: i.size_gigabytes * 1e9,
        minDisk: i.min_disk_size,
        regions: i.regions,
        ready: i.status === "available" && i.regions.length > 0,
      }));
    },
    async removeImage(id) {
      await ask("DELETE", `/v2/images/${encodeURIComponent(id)}`);
    },
  };
}
