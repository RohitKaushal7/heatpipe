import { type Clock, realClock } from "../../src/shared/times.ts";

/** Something that runs what the fake cloud's machines stand for. Without one they are only entries in a list. */
export type DropletHost = {
  create(o: {
    name: string;
    tags: string[];
    image: string;
    userData: string;
    key: string;
    /** Whose metadata it finds. DigitalOcean's without it. */
    cloud?: "oracle";
    /** What heatpipe's service on it goes by instead of its own times. */
    times?: Record<string, number>;
  }): Promise<{ address: string }>;
  status(name: string): Promise<"active" | "off">;
  off(name: string): Promise<void>;
  save(name: string, as: string): Promise<void>;
  remove(name: string): Promise<void>;
  removeAll(): Promise<void>;
  sh(name: string, cmd: string): Promise<string>;
};
export type FakeMachine = {
  id: number;
  name: string;
  tags: string[];
  status: "new" | "active" | "off";
  address: string | null;
  size: string;
  region: string;
  image: string;
  keys: number[];
  userData: string;
  createdAt: number;
  listedFrom: number;
  busyUntil: number;
  /** It is being deleted, and gone from then on. */
  goneAt?: number;
  /** Nothing runs behind it. */
  planted?: boolean;
  actions: { type: string; status: string; started_at: string; completed_at: string | null }[];
};
export type FakeImage = { id: number; name: string; bytes: number; minDisk: number; region: string; readyAt: number };
type Next = {
  /** Does what this call asks, but the answer gets lost on the way. Once. */
  loseAnswer?: string;
  /** Machines made from now on are listed only after this long. */
  listAfter?: number;
  /** Answers calls that start with `path` with an error, until cleared. */
  refuse?: { path: string; status: number; message: string; id?: string };
  /** What the token may not do: calls that start with one of these. */
  forbid?: string[];
  /** A login page answers everything: "ok" with status 200, "missing" with 404, "json" with a 404 of its own in JSON, "away"
   * sends elsewhere, to a server that would answer like the cloud. */
  portal?: "ok" | "missing" | "json" | "away";
  /** This many calls get a 503 first. */
  busy?: number;
  saveTakes?: number;
  /** For this long after its delete a machine is still shown, as active and with no tags at all, as DigitalOcean does it (seen on
   * 29 Dec 2026: about 8 seconds). */
  fades?: number;
  /** A size this account can't have. */
  refuseSize?: string;
  /** It makes no images. */
  noImages?: boolean;
};

const SIZES = [
  { slug: "s-1vcpu-1gb", vcpus: 1, memory: 1024, disk: 25, price_hourly: 0.00893 },
  { slug: "c-4", vcpus: 4, memory: 8192, disk: 50, price_hourly: 0.125 },
  { slug: "c-8", vcpus: 8, memory: 16384, disk: 100, price_hourly: 0.25 },
  { slug: "c-16", vcpus: 16, memory: 32768, disk: 200, price_hourly: 0.5 },
  { slug: "c-32", vcpus: 32, memory: 65536, disk: 400, price_hourly: 1 },
];
const REGIONS = [
  { slug: "blr1", name: "Bangalore 1", available: true },
  { slug: "fra1", name: "Frankfurt 1", available: true },
  { slug: "nyc2", name: "New York 2", available: false },
];

/** Speaks as much of DigitalOcean's API as heatpipe uses, and can misbehave. */
export function fakeCloud(o: { host?: DropletHost; clock?: Clock } = {}) {
  const team = crypto.randomUUID();
  const tags = new Set<string>();
  const clock = o.clock ?? realClock;
  const token = `dop_v1_${crypto.randomUUID().replaceAll("-", "")}`;
  const machines = new Map<string, FakeMachine>();
  const images = new Map<string, FakeImage>();
  const keys: { id: number; name: string; public_key: string }[] = [];
  const calls: string[] = [];
  const bodies: string[] = [];
  const next: Next = {};
  const hooks: { before?: (call: string) => void; after?: (call: string) => void } = {};
  let ids = 1000 + Math.floor(Math.random() * 1e6);

  const said = (id: string, message: string, status: number) => Response.json({ id, message }, { status });
  const missing = () => said("not_found", "The resource you were accessing could not be found.", 404);
  const iso = (at: number) => new Date(at).toISOString();
  const sync = async (m: FakeMachine) => {
    if (o.host && !m.planted && m.status !== "new") m.status = await o.host.status(m.name);
    return m;
  };
  const droplet = (m: FakeMachine) => ({
    id: m.id,
    name: m.name,
    tags: m.tags,
    status: m.status,
    locked: clock.now() < m.busyUntil,
    size_slug: m.size,
    region: { slug: m.region },
    created_at: iso(m.createdAt),
    networks: {
      v4: m.address
        ? [
            { ip_address: "10.0.0.9", type: "private" },
            { ip_address: m.address, type: "public" },
          ]
        : [],
    },
  });
  const paged = (url: URL, key: string, all: unknown[]) => {
    const per = Number(url.searchParams.get("per_page") ?? 20);
    const page = Number(url.searchParams.get("page") ?? 1);
    const more = all.length > page * per;
    const link = new URL(url);
    link.searchParams.set("page", `${page + 1}`);
    return Response.json({
      [key]: all.slice((page - 1) * per, page * per),
      links: more ? { pages: { next: link.href } } : {},
      meta: { total: all.length },
    });
  };

  async function answer(req: Request, url: URL, body: Record<string, unknown>): Promise<Response> {
    const [, , what, id, sub] = url.pathname.split("/");
    if (what === "account" && !id)
      return Response.json({ account: { droplet_limit: 25, status: "active", team: { name: "Acme", uuid: team } } });
    if (what === "sizes")
      return paged(
        url,
        "sizes",
        SIZES.map((s) => ({ ...s, regions: ["blr1", "fra1"], available: true })),
      );
    if (what === "regions") return paged(url, "regions", REGIONS);
    if (what === "tags") {
      if (req.method === "POST") {
        if (!body.name) return said("unprocessable_entity", "you must specify a tag name to create", 422);
        tags.add(`${body.name}`);
        return Response.json({ tag: { name: body.name } }, { status: 201 });
      }
      if (!id)
        return paged(
          url,
          "tags",
          [...tags].map((name) => ({ name })),
        );
      const known = tags.has(id) || [...machines.values()].some((m) => m.tags.includes(id));
      return known ? Response.json({ tag: { name: id } }) : missing();
    }
    if (what === "account" && id === "keys") {
      if (req.method === "GET") return paged(url, "ssh_keys", keys);
      if (keys.some((k) => k.public_key === body.public_key))
        return said("unprocessable_entity", "SSH Key is already in use on your account", 422);
      if (!body.public_key) return said("unprocessable_entity", "Key can't be blank", 422);
      const key = { id: ids++, name: `${body.name}`, public_key: `${body.public_key}` };
      keys.push(key);
      return Response.json({ ssh_key: key }, { status: 201 });
    }
    if (what === "images") {
      const list = [...images.values()];
      if (req.method === "GET")
        return paged(
          url,
          "images",
          list.map((i) => ({
            id: i.id,
            name: i.name,
            type: "snapshot",
            size_gigabytes: clock.now() >= i.readyAt ? i.bytes / 1e9 : 0,
            min_disk_size: i.minDisk,
            regions: clock.now() >= i.readyAt ? [i.region] : [],
            status: clock.now() >= i.readyAt ? "available" : "pending",
          })),
        );
      const image = list.find((i) => `${i.id}` === id);
      if (!image) return missing();
      images.delete(image.name);
      return new Response(null, { status: 204 });
    }
    if (what !== "droplets") return missing();
    if (!id && req.method === "GET") {
      const tag = url.searchParams.get("tag_name");
      const list = [...machines.values()].filter((m) => clock.now() >= m.listedFrom && (!tag || m.tags.includes(tag)));
      return paged(url, "droplets", (await Promise.all(list.map(sync))).map(droplet));
    }
    if (!id) {
      const size = SIZES.find((s) => s.slug === body.size);
      if (!size) return said("unprocessable_entity", "You specified an invalid size for Droplet creation.", 422);
      if (next.refuseSize === size.slug)
        return said("unprocessable_entity", "This size is currently restricted for your account.", 422);
      const m: FakeMachine = {
        id: ids++,
        name: `${body.name}`,
        tags: body.tags as string[],
        status: "active",
        address: "192.0.2.77",
        size: size.slug,
        region: `${body.region}`,
        image: `${body.image}`,
        keys: body.ssh_keys as number[],
        userData: `${body.user_data}`,
        createdAt: clock.now(),
        listedFrom: clock.now() + (next.listAfter ?? 0),
        busyUntil: 0,
        actions: [
          { type: "create", status: "completed", started_at: iso(clock.now()), completed_at: iso(clock.now()) },
        ],
      };
      if (o.host) {
        const from = [...images.values()].find((i) => `${i.id}` === m.image)?.name ?? m.image;
        const key = keys.find((k) => m.keys.includes(k.id))?.public_key ?? "";
        Object.assign(m, await o.host.create({ name: m.name, tags: m.tags, image: from, userData: m.userData, key }));
      }
      machines.set(`${m.id}`, m);
      return Response.json({ droplet: { ...droplet(m), status: "new", networks: { v4: [] } } }, { status: 202 });
    }
    const m = machines.get(id);
    if (m?.goneAt !== undefined && clock.now() >= m.goneAt) machines.delete(id);
    if (!machines.has(id) || !m || clock.now() < m.listedFrom) return missing();
    if (sub === "actions") {
      if (req.method === "GET") return paged(url, "actions", [...m.actions].reverse());
      if (clock.now() < m.busyUntil) return said("unprocessable_entity", "Droplet already has a pending event.", 422);
      if (body.type === "snapshot" && next.noImages) return said("unprocessable_entity", "no images today", 422);
      const takes = body.type === "snapshot" ? (next.saveTakes ?? 0) : 0;
      if (body.type === "power_off") {
        await o.host?.off(m.name);
        m.status = "off";
      } else if (body.type === "snapshot") {
        await o.host?.save(m.name, `${body.name}`);
        const minDisk = SIZES.find((s) => s.slug === m.size)!.disk;
        const readyAt = clock.now() + takes;
        images.set(`${body.name}`, { id: ids++, name: `${body.name}`, bytes: 5e9, minDisk, region: m.region, readyAt });
        m.busyUntil = readyAt;
      }
      const at = iso(clock.now());
      m.actions.push({
        type: `${body.type}`,
        status: takes ? "in-progress" : "completed",
        started_at: at,
        completed_at: takes ? null : at,
      });
      return Response.json({ action: { id: ids++, status: "in-progress", type: body.type } }, { status: 201 });
    }
    if (req.method === "DELETE" && next.fades) {
      m.goneAt ??= clock.now() + next.fades;
      m.tags = [];
      return new Response(null, { status: 204 });
    }
    if (req.method === "DELETE") {
      machines.delete(id);
      await o.host?.remove(m.name);
      return new Response(null, { status: 204 });
    }
    return Response.json({ droplet: droplet(await sync(m)) });
  }

  const visits: (string | null)[] = [];
  const elsewhere = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      visits.push(req.headers.get("authorization"));
      return missing();
    },
  });
  const page = "<!doctype html><title>Welcome to Hotel Wi-Fi</title>";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const call = `${req.method} ${url.pathname}${url.search}`;
      if (next.portal) {
        if (next.portal === "away") return Response.redirect(`${elsewhere.url.origin}/login`, 302);
        if (next.portal === "json") return Response.json({ id: "no_page", message: "no such page" }, { status: 404 });
        return new Response(page, {
          status: next.portal === "ok" ? 200 : 404,
          headers: { "content-type": "text/html" },
        });
      }
      const text = await req.text();
      calls.push(call);
      bodies.push(text);
      hooks.before?.(call);
      if (req.headers.get("authorization") !== `Bearer ${token}`)
        return said("Unauthorized", "Unable to authenticate you", 401);
      if (next.forbid?.some((path) => call.startsWith(path)))
        return said("Forbidden", "You are not authorized to perform this operation", 403);
      if (next.busy) {
        next.busy--;
        return new Response("<html>503 Service Temporarily Unavailable</html>", { status: 503 });
      }
      if (next.refuse && call.startsWith(next.refuse.path))
        return said(next.refuse.id ?? "forbidden", next.refuse.message, next.refuse.status);
      const res = await answer(req, url, text ? JSON.parse(text) : {});
      hooks.after?.(`${call} ${res.status}`);
      if (next.loseAnswer && call.startsWith(next.loseAnswer)) {
        next.loseAnswer = undefined;
        return new Response("<html>504 Gateway Time-out</html>", { status: 504 });
      }
      return res;
    },
  });
  return {
    url: server.url.origin,
    token,
    machines,
    images,
    calls,
    bodies,
    next,
    hooks,
    /** Who came to the server that `portal: "away"` sends to. */
    visits,
    /** Puts a machine there that nobody asked this fake for. */
    plant(m: Partial<FakeMachine> & { name: string }): FakeMachine {
      const made: FakeMachine = {
        id: ids++,
        tags: [],
        status: "active",
        address: "192.0.2.78",
        size: "c-16",
        region: "blr1",
        image: "ubuntu-24-04-x64",
        keys: [],
        userData: "",
        createdAt: clock.now(),
        listedFrom: 0,
        busyUntil: 0,
        actions: [],
        planted: true,
        ...m,
      };
      machines.set(`${made.id}`, made);
      return made;
    },
    stop() {
      void server.stop(true);
      void elsewhere.stop(true);
    },
  };
}
export type FakeCloud = ReturnType<typeof fakeCloud>;
