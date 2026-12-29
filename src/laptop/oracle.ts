import { createHash, createPrivateKey, type KeyObject, sign } from "node:crypto";
import {
  type Cloud,
  type CloudMachine,
  CloudRefused,
  CloudUnreachable,
  type Kind,
  readSize,
  type Size,
  TITLES,
} from "./cloud.ts";

const TRIES = 4;
const TIMEOUT = 15_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** What an account at Oracle is reached with. As JSON it is what heatpipe calls the account's token. */
export type OracleKey = {
  tenancy: string;
  user: string;
  fingerprint: string;
  region: string;
  /** The one that is heatpipe's own: the user can do nothing outside of it. */
  compartment: string;
  subnet: string;
  /** Availability domains: the buildings of a region. Many have only one. */
  ads: string[];
  /** The private half, as PEM. */
  key: string;
};
const PARTS = ["tenancy", "user", "fingerprint", "region", "compartment", "subnet", "ads", "key"] as const;

export function readOracleKey(token: string): OracleKey {
  let k: Partial<OracleKey> | null = null;
  try {
    k = JSON.parse(token);
  } catch {}
  if (!k || typeof k !== "object") throw new Error("That isn't a key for Oracle Cloud. Run heatpipe init.");
  const lacks = PARTS.filter((p) => !k[p]?.length);
  if (lacks.length > 0) throw new Error(`The key for Oracle Cloud lacks: ${lacks.join(", ")}. Run heatpipe init.`);
  return k as OracleKey;
}

/** The kinds of machines heatpipe uses there: any number of CPUs and any memory. In dollars an hour, a core has two CPUs. The first
 * is what is offered; the others stand in when there is no room for it. */
const KINDS: Record<Kind, { shape: string; core: number; gb: number }> = {
  e5: { shape: "VM.Standard.E5.Flex", core: 0.03, gb: 0.002 },
  e6: { shape: "VM.Standard.E6.Flex", core: 0.03, gb: 0.002 },
  e4: { shape: "VM.Standard.E4.Flex", core: 0.025, gb: 0.0015 },
};
const CPUS = [4, 8, 12, 16, 24, 32];
/** Where nothing is written. A disk there is as fast as it is large. */
const DISK = 50;

type Instance = {
  id: string;
  displayName: string;
  freeformTags?: Record<string, string>;
  lifecycleState: string;
  shape: string;
  shapeConfig?: { ocpus: number; memoryInGBs: number };
  region: string;
  timeCreated: string;
};
type Image = { id: string; displayName: string; compartmentId: string | null };
type Disk = {
  id: string;
  displayName: string;
  freeformTags?: Record<string, string>;
  lifecycleState: string;
  sizeInGBs: number;
  timeCreated: string;
  /** A copy can be used before all of it is there, but what is missing yet is read slowly. */
  isHydrated?: boolean;
};
/** What marks a disk that heatpipe keeps to start machines from, as { heatpipe: "saved" }. */
const SAVED = "saved";
const FAST = 20; // (units of a disk's performance. The most that every machine can use)
type Json = Record<string, unknown>;
type Answer = { said: unknown; nextPage: string | null };

/** Oracle understood and said no, in this one of its codes. */
class OracleRefused extends CloudRefused {
  constructor(
    message: string,
    status: number,
    readonly code: string,
  ) {
    super(message, status);
  }
}
/** For what comes back as null when the key may not ask. */
const orMissing = <T>(got: T | null): T => {
  if (got === null) throw new CloudRefused("Oracle says: this key may not see that.", 403);
  return got;
};
/** What it says of things that don't exist, and in the same words of things that the key may not see. */
const isMissing = (e: unknown): boolean => e instanceof OracleRefused && e.status === 404;
const isFull = (e: unknown): boolean => e instanceof OracleRefused && e.code === "OutOfHostCapacity";

/** Oracle Cloud's API. `disk` and `size` are what the account's configuration says. `sleep` is how it waits. */
export function oracleCloud(
  token: string,
  o: {
    api?: string;
    size?: string;
    disk?: number;
    sleep?: (ms: number) => Promise<unknown>;
    now?: () => number;
  } = {},
): Cloud {
  const me = readOracleKey(token);
  const api = o.api ?? process.env.HEATPIPE_OCI_API;
  const sleep = o.sleep ?? Bun.sleep;
  const now = o.now ?? Date.now;
  const size = o.disk ?? DISK;
  const q = encodeURIComponent;
  const ours = `compartmentId=${q(me.compartment)}`;
  const unreachable = (why: string) => new CloudUnreachable(`Oracle can't be reached: ${why}`);

  let signer: KeyObject | null = null;
  /** As Oracle wants it: what is asked, when, of whom, and what is sent, all signed. */
  function signed(method: string, url: URL, text: string): Record<string, string> {
    const h: Record<string, string> = { "x-date": new Date().toUTCString(), host: url.host };
    if (method === "POST" || method === "PUT") {
      h["content-length"] = `${Buffer.byteLength(text)}`;
      h["content-type"] = "application/json";
      h["x-content-sha256"] = createHash("sha256").update(text).digest("base64");
    }
    const target = "(request-target)";
    const names = [target, ...Object.keys(h)];
    const asked = `${method.toLowerCase()} ${url.pathname}${url.search}`;
    const what = names.map((n) => `${n}: ${n === target ? asked : h[n]}`).join("\n");
    signer ??= createPrivateKey(me.key);
    const signature = sign("RSA-SHA256", Buffer.from(what), signer).toString("base64");
    const by = `keyId="${me.tenancy}/${me.user}/${me.fingerprint}",algorithm="rsa-sha256",headers="${names.join(" ")}"`;
    return { ...h, Authorization: `Signature version="1",${by},signature="${signature}"` };
  }

  async function once(method: string, path: string, body?: Json, retryToken?: string): Promise<Answer> {
    const isLimits = path.startsWith("/20190729/");
    const base = api ?? (isLimits ? `https://limits.${me.region}.oci` : `https://iaas.${me.region}`);
    const url = new URL(`${base}${api ? "" : ".oraclecloud.com"}${path}`);
    const text = body ? JSON.stringify(body) : "";
    let res: Response;
    let answer: string;
    try {
      res = await fetch(url, {
        method,
        headers: { ...signed(method, url, text), ...(retryToken ? { "opc-retry-token": retryToken } : {}) },
        body: method === "POST" || method === "PUT" ? text : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT),
      });
      answer = await res.text();
    } catch (e) {
      throw unreachable((e as Error).message);
    }
    if (!res.headers.get("opc-request-id")) throw unreachable(`something else answered (${res.status})`);
    if (res.ok && !answer) return { said: null, nextPage: null };
    let said: unknown;
    try {
      said = JSON.parse(answer);
    } catch {
      throw unreachable(`it answered ${res.status}`);
    }
    if (res.ok) return { said, nextPage: res.headers.get("opc-next-page") };
    const { code, message } = (said ?? {}) as { code?: unknown; message?: unknown };
    if (typeof code !== "string" || typeof message !== "string") throw unreachable(`it answered ${res.status}`);
    // (this one comes as if its server had failed)
    if (/out of host capacity/i.test(message)) throw new OracleRefused(message, 503, "OutOfHostCapacity");
    if (res.status >= 500 || res.status < 400) throw unreachable(`it answered ${res.status}`);
    const hint =
      res.status === 401
        ? ". It no longer accepts this key, or this laptop's clock is wrong. Run heatpipe init for a new one."
        : "";
    // (in the middle of something: as DigitalOcean says it, and it passes)
    const status = code === "IncorrectState" ? 422 : res.status;
    throw new OracleRefused(`Oracle says: ${message.replace(/\.$/, "")}${hint || "."}`, status, code);
  }
  /** The same until there is an answer. A key that was just made is refused by some of its servers for minutes. */
  async function ask(method: string, path: string, body?: Json): Promise<Answer> {
    for (let tries = 1; ; tries++) {
      try {
        return await once(method, path, body);
      } catch (e) {
        const isPassing = e instanceof OracleRefused && (e.status === 401 || e.status === 429);
        if (!(e instanceof CloudUnreachable || isPassing) || tries === TRIES) throw e;
        await sleep((SECOND / 2) * 2 ** (tries - 1));
      }
    }
  }
  const whole = <T extends { id: string }>(a: Answer): T => {
    if (typeof (a.said as T | null)?.id !== "string") throw unreachable("its answer isn't what was asked for");
    return a.said as T;
  };
  const one = async <T extends { id: string }>(method: string, path: string): Promise<T> =>
    whole<T>(await ask(method, path));
  /** Has something made, and asks again under the same token, by which Oracle knows that it is the same. Until `until`: a laptop that
   * slept meanwhile has given it up. It takes about one start a minute, for everybody in the account together.
   *
   * Once an answer was lost, a refusal says nothing about what became of the first. Then it isn't known whether there is something. */
  async function make<T extends { id: string }>(path: string, body: Json, token: string, until: number): Promise<T> {
    let isUnsure = false;
    for (let tries = 1; ; tries++) {
      try {
        return whole<T>(await once("POST", path, body, token));
      } catch (e) {
        if (e instanceof CloudUnreachable) isUnsure = true;
        const isBusy = e instanceof OracleRefused && e.status === 429;
        const isPassing = isBusy || e instanceof CloudUnreachable || (e instanceof OracleRefused && e.status === 401);
        const wait = isBusy ? 20 * SECOND : (SECOND / 2) * 2 ** (tries - 1);
        let canGoOn = isPassing && (isBusy || tries < TRIES) && now() + wait <= until;
        if (canGoOn) await sleep(wait);
        canGoOn &&= now() <= until;
        if (canGoOn) continue;
        if (isUnsure) throw e instanceof CloudUnreachable ? e : unreachable((e as Error).message);
        if (isBusy)
          throw new CloudRefused("Oracle takes no more starts from this account at the moment. Try again later.", 429);
        throw e;
      }
    }
  }
  /** All of a list. It comes 100 at a time. A list that can't be had is "not allowed", whatever Oracle calls it: a list of nothing
   * would be an empty one. */
  async function all<T>(path: string): Promise<T[]> {
    const found: T[] = [];
    for (let page: string | null = ""; page !== null; ) {
      const { said, nextPage }: Answer = await ask("GET", page ? `${path}&page=${q(page)}` : path).catch((e) => {
        throw isMissing(e) ? new CloudRefused("Oracle says: this key may not see that.", 403) : e;
      });
      if (!Array.isArray(said)) throw unreachable("its answer isn't a list");
      found.push(...(said as T[]));
      page = nextPage;
    }
    return found;
  }

  const instances = () => all<Instance>(`/20160918/instances?${ours}`);
  /** They stay the same as long as a machine is there. */
  const addresses = new Map<string, string>();
  async function addressOf(id: string): Promise<string | null> {
    const known = addresses.get(id);
    if (known) return known;
    // (that it can't be read is no reason not to know the machine, or not to delete it)
    return lookUp(id).catch((e) => {
      if (e instanceof CloudRefused) return null;
      throw e;
    });
  }
  async function lookUp(id: string): Promise<string | null> {
    const [first] = await all<{ vnicId?: string }>(`/20160918/vnicAttachments?${ours}&instanceId=${q(id)}`);
    if (!first?.vnicId) return null;
    const { said } = await ask("GET", `/20160918/vnics/${q(first.vnicId)}`);
    const { publicIp } = (said ?? {}) as { publicIp?: string };
    if (publicIp) addresses.set(id, publicIp);
    return publicIp ?? null;
  }
  const STATES: Record<string, CloudMachine["status"]> = {
    ...{ PROVISIONING: "new", STARTING: "new", STOPPED: "off", TERMINATING: "going" },
  };
  const tagsOf = (i: Instance) =>
    Object.entries(i.freeformTags ?? {}).flatMap(([k, v]) => (k === "heatpipe" ? [k, v] : [`${k}:${v}`]));
  function machine(i: Instance): CloudMachine {
    const kind = (Object.keys(KINDS) as Kind[]).find((k) => KINDS[k].shape === i.shape);
    const { ocpus = 0, memoryInGBs = 0 } = i.shapeConfig ?? {};
    return {
      ...{ id: i.id, name: i.displayName, tags: tagsOf(i), status: STATES[i.lifecycleState] ?? "active" },
      address: addresses.get(i.id) ?? null,
      size: kind ? `${kind}-${ocpus * 2}-${memoryInGBs}` : i.shape,
      region: me.region,
      createdAt: Date.parse(i.timeCreated),
    };
  }
  async function get(id: string): Promise<CloudMachine | null> {
    const path = `/20160918/instances/${q(id)}`;
    let i = await one<Instance>("GET", path).catch((e) => {
      if (isMissing(e)) return null;
      throw e;
    });
    if (!i) {
      // That may only mean "not allowed". It is gone if the list, which has to be there, lacks it too.
      i = (await instances()).find((x) => x.id === id) ?? null;
      if (i && i.lifecycleState !== "TERMINATED") throw unreachable("its answers contradict each other");
    }
    if (!i || i.lifecycleState === "TERMINATED") return null;
    if (/RUNNING|STARTING/.test(i.lifecycleState)) await addressOf(id);
    return machine(i);
  }

  // What heatpipe saves there is a disk, not an image: a machine from an image waits for a minute more, because every part of its disk
  // is fetched when it is first read. A machine starts from the kept disk itself, and a copy of that is made just before, for the next.
  /** The disks that are kept, and used by nothing. Oracle still shows the disk of a machine that has just gone, as if it were free, but
   * also that a machine had it. */
  async function kept(name?: string): Promise<(Disk & { ad: string })[]> {
    const free = await unused((d, uses) => d.freeformTags?.heatpipe === SAVED && uses.length === 0);
    return free.filter((d) => name === undefined || d.displayName === name);
  }
  type Use = { bootVolumeId: string; instanceId: string };
  async function unused(isIt: (d: Disk, uses: Use[]) => boolean): Promise<(Disk & { ad: string })[]> {
    const found = await Promise.all(
      me.ads.map(async (ad) => {
        const about = `${ours}&availabilityDomain=${q(ad)}`;
        const [disks, uses] = await Promise.all([
          all<Disk>(`/20160918/bootVolumes?${about}`),
          all<Use>(`/20160918/bootVolumeAttachments?${about}`),
        ]);
        const of = Map.groupBy(uses, (u) => u.bootVolumeId);
        return disks
          .filter((d) => /^(PROVISIONING|RESTORING|AVAILABLE)$/.test(d.lifecycleState) && isIt(d, of.get(d.id) ?? []))
          .map((d) => ({ ...d, ad }));
      }),
    );
    return found.flat();
  }
  /** As large as the configuration says, or as the disk is if that is larger: a copy can't be smaller. The machine that starts from it
   * finds out by itself. */
  async function copy(disk: Pick<Disk, "id" | "sizeInGBs">, ad: string, name: string, token: string, until: number) {
    const about = {
      ...{ compartmentId: me.compartment, availabilityDomain: ad, displayName: name, vpusPerGB: FAST },
      ...{ sizeInGBs: Math.max(size, disk.sizeInGBs), freeformTags: { heatpipe: SAVED } },
      sourceDetails: { type: "bootVolume", id: disk.id },
    };
    await make<Disk>("/20160918/bootVolumes", about, token, until);
  }
  /** One of the kept disks of this name that can be used now, those first that have everything on them. */
  async function diskFor(name: string, until: number): Promise<{ all: Disk[]; ready: (Disk & { ad: string })[] }> {
    for (; ; await sleep(2 * SECOND)) {
      const there = await kept(name);
      const ready = there
        .filter((d) => d.lifecycleState === "AVAILABLE")
        .sort((a, b) => Number(b.isHydrated ?? true) - Number(a.isHydrated ?? true));
      if (ready.length > 0) return { all: there, ready };
      if (there.length === 0 || now() >= until)
        throw new CloudRefused(`Oracle has no disk ${name} any more. Try again: the next machine is set up anew.`, 404);
    }
  }

  /** How many cores of a kind the account may have in all, and has left. Null if the key may not ask. */
  async function limitOf(kind: Kind, ad: string): Promise<{ all: number; left: number } | null> {
    const path = `/20190729/services/compute/limits/standard-${kind}-core-count/resourceAvailability`;
    const about = `compartmentId=${q(me.tenancy)}&availabilityDomain=${q(ad)}`;
    const answer = await ask("GET", `${path}?${about}`).catch((e) => {
      if (e instanceof CloudRefused) return null;
      throw e;
    });
    const { used, available } = (answer?.said ?? {}) as { used?: number; available?: number };
    return typeof used === "number" && typeof available === "number"
      ? { all: used + available, left: available }
      : null;
  }
  /** Which kinds there is room for at this moment, by Oracle's own report. Null if the key may not ask. */
  async function roomIn(ad: string, cores: number, memory: number): Promise<Set<string> | null> {
    const instanceShapeConfig = { ocpus: cores, memoryInGBs: memory };
    const shapeAvailabilities = Object.values(KINDS).map((k) => ({ instanceShape: k.shape, instanceShapeConfig }));
    const about = { compartmentId: me.tenancy, availabilityDomain: ad, shapeAvailabilities };
    const answer = await ask("POST", "/20160918/computeCapacityReports", about).catch((e) => {
      if (e instanceof CloudRefused) return null;
      throw e;
    });
    type Room = { instanceShape: string; availabilityStatus: string };
    const said = (answer?.said as { shapeAvailabilities?: Room[] } | undefined)?.shapeAvailabilities;
    return said ? new Set(said.filter((s) => s.availabilityStatus === "AVAILABLE").map((s) => s.instanceShape)) : null;
  }
  /** Where a machine of these numbers can be, the kind that was asked for first. One of ours that is on its way out still counts,
   * also for a while after it is gone, so its place is waited for. */
  async function placesFor(
    want: Kind,
    cores: number,
    memory: number,
    ads: string[],
    /** Whose machines are on their way out when they are stopped, and who is told that they are waited for. Without it nothing is. */
    waits?: { tag: string; late: () => void },
  ): Promise<{ kind: Kind; ad: string }[]> {
    const kinds = [want, ...(Object.keys(KINDS) as Kind[]).filter((k) => k !== want)];
    const rooms = await Promise.all(ads.map(async (ad) => ({ ad, room: await roomIn(ad, cores, memory) })));
    let isWaiting = false;
    for (let waited = 0; ; waited += 5 * SECOND, await sleep(5 * SECOND)) {
      const options = await Promise.all(
        kinds.flatMap((kind) =>
          rooms.map(async ({ ad, room }) => ({ kind, ad, room, limit: await limitOf(kind, ad) })),
        ),
      );
      const fits = options.filter((p) => (p.limit?.left ?? cores) >= cores);
      const free = fits.filter((p) => (p.room ? p.room.has(KINDS[p.kind].shape) : p.kind === want));
      if (free.length > 0) return free;
      const own = options.filter((p) => p.kind === want);
      const most = Math.max(...own.map((p) => p.limit?.all ?? cores));
      const hasRoom = own.some((p) => !p.room || p.room.has(KINDS[want].shape));
      // The place is there, and only taken: by one of ours that goes?
      if (waits && hasRoom && most >= cores) {
        const before = (await instances()).filter((i) => i.freeformTags?.heatpipe);
        // (another laptop's that is stopped may be so for days: that laptop is away)
        const isGoing = before.some(
          (i) =>
            i.lifecycleState === "TERMINATING" ||
            (i.freeformTags?.heatpipe === waits.tag && i.lifecycleState.startsWith("STOP")),
        );
        isWaiting ||= isGoing || before.some((i) => i.lifecycleState === "TERMINATED");
        if (isGoing ? waited < 10 * MINUTE : isWaiting && waited < 2 * MINUTE) {
          waits.late();
          continue;
        }
      }
      if (!hasRoom) throw noRoom(cores);
      const why =
        most < cores
          ? `and ${cores * 2} are asked for`
          : `and too few of them are free for a machine with ${cores * 2}`;
      throw new CloudRefused(`This Oracle account can have ${most * 2} CPUs of that kind at a time, ${why}.`, 422);
    }
  }
  /** What room() found, for the machine that is made right after. */
  let places: { slug: string; found: { kind: Kind; ad: string }[] } | null = null;
  const noRoom = (cores: number) =>
    new CloudRefused(
      `Oracle has no room for a machine with ${cores * 2} CPUs in ${me.region} at the moment. Try again later.`,
      503,
    );
  const sizeOf = (slug: string, isOffered: boolean): Size[] => {
    const s = readSize(slug);
    if (!s) return [];
    const { core, gb } = KINDS[s.kind];
    const price = Number(((s.cpus / 2) * core + s.memory * gb).toFixed(4));
    return [{ slug, cpus: s.cpus, memory: s.memory * 1024, disk: size, price, regions: [me.region], isOffered }];
  };

  return {
    title: TITLES.oracle,
    seesOff: false,
    keeps: 1, // (a disk costs ten times what an image does)
    async room(slug, tag, late) {
      const s = readSize(slug);
      if (s) places = { slug, found: await placesFor(s.kind, s.cpus / 2, s.memory, me.ads, { tag, late }) };
    },
    near: (region) => `iaas.${region}.oraclecloud.com`,
    page: (id) => `https://cloud.oracle.com/compute/instances/${id}?region=${me.region}`,
    async plain() {
      const about = `operatingSystem=${q("Canonical Ubuntu")}&operatingSystemVersion=24.04&shape=${KINDS.e5.shape}`;
      const found = await all<Image>(`/20160918/images?${ours}&${about}&sortBy=TIMECREATED&sortOrder=DESC`);
      // (an image that somebody made of theirs counts as Ubuntu too, and is newer)
      const plain = found.find((i) => !i.compartmentId && /^Canonical-Ubuntu-24\.04-\d/.test(i.displayName));
      if (!plain) throw new CloudRefused("Oracle offers no Ubuntu 24.04 in this region.", 404);
      return plain.id;
    },
    /** Whether it may delete can't be asked without deleting: Oracle gives no answer that says it. */
    async missing() {
      const needs: [string, () => Promise<unknown>][] = [
        ["machines", instances],
        ["disks", () => kept()],
        ["the network", () => ask("GET", `/20160918/subnets/${q(me.subnet)}`)],
        ["the account's limits", () => limitOf("e5", me.ads[0]!).then(orMissing)],
        ["Oracle's free capacity", () => roomIn(me.ads[0]!, 1, 2).then(orMissing)],
      ];
      const lacks = await Promise.all(
        needs.map(async ([what, look]) => {
          try {
            await look();
          } catch (e) {
            if (isMissing(e) || (e instanceof CloudRefused && e.status === 403)) return [what];
            throw e;
          }
          return [];
        }),
      );
      return lacks.flat();
    },
    // (a compartment is one in all regions, but what is in it isn't)
    account: async () => ({ id: `${me.region}/${me.compartment}`, team: null, machines: 1 }),
    // (tags need no making there, and a machine is given the key itself)
    hasTag: async () => true,
    addTag: async () => {},
    addKey: async (_name, publicKey) => publicKey,
    async sizes() {
      // (of the first kind that the account may have at all)
      let slugs: string[] = [];
      for (const kind of Object.keys(KINDS) as Kind[]) {
        const limits = await Promise.all(me.ads.map((ad) => limitOf(kind, ad)));
        const most = 2 * Math.max(...limits.map((l) => l?.all ?? Number.POSITIVE_INFINITY));
        slugs = CPUS.filter((n) => n <= most).map((n) => `${kind}-${n}-${n * 2}`);
        if (slugs.length > 0) break;
      }
      const own = o.size && !slugs.includes(o.size) ? sizeOf(o.size, false) : [];
      return [...slugs.flatMap((s) => sizeOf(s, true)), ...own];
    },
    regions: async () => [{ slug: me.region, name: me.region }],
    async create(m) {
      const s = readSize(m.size);
      if (!s) throw new CloudRefused(`"${m.size}" is no size at Oracle. They are like e5-16-32: 16 CPUs, 32 GB.`, 422);
      const cores = s.cpus / 2;
      const until = now() + 100 * SECOND; // (for all of it: after two minutes the record gives the machine up)
      const isPlain = m.image.startsWith("ocid1.image.");
      const disks = isPlain ? null : await diskFor(m.image, until);
      const found = places?.slug === m.size ? places.found : await placesFor(s.kind, cores, s.memory, me.ads);
      places = null; // (good for once, right after it was looked at)
      // A disk stays where it is. With room only elsewhere, the machine starts from nothing there: later than from the disk, but it does.
      const near = disks ? found.filter((p) => disks.ready.some((d) => d.ad === p.ad)) : [];
      const image = isPlain ? m.image : near.length > 0 ? "" : await this.plain();
      let hasNext = near.length === 0 || disks!.all.length > 1;
      for (const { kind, ad } of near.length > 0 ? near : found) {
        const disk = near.length > 0 ? disks!.ready.find((d) => d.ad === ad) : undefined;
        if (disk && !hasNext) {
          hasNext = true;
          // (without one the next machine is set up anew, which is no reason to have none now)
          await copy(disk, ad, m.image, `${m.name}-next`, until).catch((e) =>
            console.error(`${m.image} isn't copied for the next machine: ${(e as Error).message}`),
          );
        }
        const body = {
          compartmentId: me.compartment,
          availabilityDomain: ad,
          displayName: m.name,
          freeformTags: { heatpipe: m.tags.find((t) => t !== "heatpipe") ?? "" },
          shape: KINDS[kind].shape,
          shapeConfig: { ocpus: cores, memoryInGBs: s.memory },
          sourceDetails: disk
            ? { sourceType: "bootVolume", bootVolumeId: disk.id }
            : { sourceType: "image", imageId: image, bootVolumeSizeInGBs: size, bootVolumeVpusPerGB: FAST },
          createVnicDetails: { subnetId: me.subnet, assignPublicIp: true },
          metadata: { ssh_authorized_keys: m.keys.join("\n"), user_data: Buffer.from(m.userData).toString("base64") },
          instanceOptions: { areLegacyImdsEndpointsDisabled: true },
          agentConfig: { areAllPluginsDisabled: true },
        };
        try {
          const token = `${m.name}-${kind}-${me.ads.indexOf(ad)}`;
          const { id } = await make<Instance>("/20160918/instances", body, token, until);
          // From now on it is this machine's, and goes with it. That it is in use says the same, so this may fail.
          const its = { displayName: `${m.name} (Boot Volume)`, freeformTags: {} };
          if (disk) await ask("PUT", `/20160918/bootVolumes/${q(disk.id)}`, its).catch(() => {});
          return id;
        } catch (e) {
          if (!isFull(e)) throw e; // (full by now: the next)
        }
      }
      throw noRoom(cores);
    },
    get,
    async list(tag) {
      const there = (await instances()).filter((i) => i.lifecycleState !== "TERMINATED");
      return there.map(machine).filter((m) => m.tags.includes(tag));
    },
    async remove(id) {
      try {
        await ask("DELETE", `/20160918/instances/${q(id)}?preserveBootVolume=false`);
      } catch (e) {
        if (!(e instanceof OracleRefused) || (e.status !== 404 && e.status !== 422)) throw e;
        const now = await get(id); // (going or gone is what was wanted)
        if (!now || now.status === "going") return;
        throw e.status === 404 ? new CloudRefused("Oracle says: this key may not delete it.", 403) : e;
      }
    },
    /** As if someone pressed its button: it shuts down in order. */
    async off(id) {
      await one("POST", `/20160918/instances/${q(id)}?action=SOFTSTOP`);
    },
    async save(id, name) {
      for (const ad of me.ads) {
        const about = `${ours}&availabilityDomain=${q(ad)}&instanceId=${q(id)}`;
        const [its] = await all<Use>(`/20160918/bootVolumeAttachments?${about}`);
        if (!its) continue;
        const disk = await one<Disk>("GET", `/20160918/bootVolumes/${q(its.bootVolumeId)}`);
        return copy(disk, ad, name, name, now() + 100 * SECOND);
      }
      throw new CloudRefused("Oracle says: this machine has no disk.", 404);
    },
    /** They go by their names: there can be two disks of one, the one that is used next and a copy of it. */
    async images() {
      const names = Map.groupBy(await kept(), (d) => d.displayName);
      return [...names].map(([name, disks]) => ({
        ...{ id: name, name, bytes: disks[0]!.sizeInGBs * 1e9, minDisk: disks[0]!.sizeInGBs, regions: [me.region] },
        ready: disks.some((d) => d.lifecycleState === "AVAILABLE"),
      }));
    },
    async idleDisks() {
      const live = new Set((await instances()).filter((i) => i.lifecycleState !== "TERMINATED").map((i) => i.id));
      const idle = await unused((_, uses) => !uses.some((u) => live.has(u.instanceId)));
      const OF = " (Boot Volume)"; // (how Oracle calls the disk of a machine, and we too)
      return idle.map((d) => ({
        ...{ id: d.id, name: d.displayName.replace(OF, ""), bytes: d.sizeInGBs * 1e9 },
        isSaved: d.freeformTags?.heatpipe === SAVED,
      }));
    },
    async removeDisk(id) {
      await ask("DELETE", `/20160918/bootVolumes/${q(id)}`).catch((e) => {
        if (!isMissing(e)) throw e;
      });
    },
    async removeImage(name) {
      for (const { id } of await kept(name))
        await ask("DELETE", `/20160918/bootVolumes/${q(id)}`).catch(async (e) => {
          if (!isMissing(e)) throw e;
          if ((await kept(name)).some((d) => d.id === id))
            throw new CloudRefused("Oracle says: this key may not delete it.", 403);
        });
    },
  };
}
