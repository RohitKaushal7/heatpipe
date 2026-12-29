import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { type Clock, realClock } from "../../src/shared/times.ts";
import type { DropletHost } from "./fake.ts";

export type FakeInstance = {
  id: string;
  displayName: string;
  freeformTags: Record<string, string>;
  lifecycleState: string;
  shape: string;
  shapeConfig: { ocpus: number; memoryInGBs: number };
  availabilityDomain: string;
  timeCreated: string;
  address: string;
  /** What it was asked for with. */
  asked: Record<string, unknown>;
  /** The disk it starts from. */
  disk: string;
  /** The state it goes to, and when. */
  next?: { at: number; state: string };
};
export type FakeOracleImage = { id: string; displayName: string; compartmentId: string | null };
export type FakeVolume = {
  id: string;
  displayName: string;
  freeformTags: Record<string, string>;
  lifecycleState: string;
  sizeInGBs: number;
  availabilityDomain: string;
  timeCreated: string;
  /** A copy is there after this, and filled after the other. */
  readyAt: number;
  filledAt: number;
  goesAt?: number;
};
type Next = {
  /** Does what this call asks, but the answer gets lost on the way. Once. */
  loseAnswer?: string;
  /** This many questions are refused as from a key it doesn't know, as some of its servers do for minutes after a key is made. */
  unknownKey?: number;
  /** What the key may not do: calls that start with one of these. Oracle says of these what it says of things that don't exist. */
  deny?: string[];
  /** It has forgotten what was asked for with which token. */
  forgetTokens?: boolean;
  /** This many starts are refused because there were too many. */
  tooMany?: number;
  /** Shapes it has no room for. */
  full?: string[];
  /** An availability domain without room for anything. */
  fullAd?: string;
  /** The same, but its report on that doesn't know it yet. */
  fullUnsaid?: string[];
  /** Kinds this account can't have at all. */
  none?: string[];
  /** A login page answers everything. */
  portal?: boolean;
  /** How long a machine takes to start and to be deleted, and a disk to be copied. */
  startTakes?: number;
  goingTakes?: number;
  copyTakes?: number;
  /** It copies no disks. */
  noCopies?: boolean;
  /** The disk of a machine that is gone is still shown for this long. */
  diskStays?: number;
  /** A deleted machine is counted against the limits for this long. */
  countsOn?: number;
};
const PLAIN = "Canonical-Ubuntu-24.04-2026.11.05-0";

/** Speaks as much of Oracle's API as heatpipe uses, checks every signature, and can misbehave. */
export function fakeOracle(
  o: { host?: DropletHost; clock?: Clock; cores?: number; plain?: string; ads?: string[] } = {},
) {
  const clock = o.clock ?? realClock;
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ocid = (kind: string) =>
    `ocid1.${kind}.oc1.ap-test-1.${`${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "").slice(0, 60)}`;
  const key = {
    tenancy: ocid("tenancy"),
    user: ocid("user"),
    fingerprint: "11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00",
    region: "ap-test-1",
    compartment: ocid("compartment"),
    subnet: ocid("subnet"),
    ads: o.ads ?? ["test:AD-1"],
    key: pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
  /** Any other key that it accepts, by its fingerprint. */
  const keys = new Map<string, string>([
    [key.fingerprint, pair.publicKey.export({ type: "spki", format: "pem" }) as string],
  ]);
  const machines = new Map<string, FakeInstance>();
  const images: FakeOracleImage[] = Array.from({ length: 230 }, (_, i) => ({
    ...{ id: ocid("image"), displayName: i === 0 ? PLAIN : `Oracle-Linux-9-${i}`, compartmentId: null },
  }));
  const volumes = new Map<string, FakeVolume>();
  const tokens = new Map<string, { id: string; body: string }>();
  const calls: string[] = [];
  const next: Next = {};
  const hooks: { after?: (call: string) => void } = {};
  const goneAt = new Map<string, number>();
  let requests = 0;

  const json = (body: unknown, status = 200, more: Record<string, string> = {}) =>
    Response.json(body, { status, headers: { "opc-request-id": `r${++requests}`, ...more } });
  const said = (status: number, code: string, message: string) => json({ code, message }, status);
  const empty = () => new Response(null, { status: 204, headers: { "opc-request-id": `r${++requests}` } });
  const missing = () => said(404, "NotAuthorizedOrNotFound", "Authorization failed or requested resource not found.");
  const paged = (url: URL, all: unknown[]) => {
    const at = Number(url.searchParams.get("page") ?? 0);
    return json(all.slice(at, at + 100), 200, all.length > at + 100 ? { "opc-next-page": `${at + 100}` } : {});
  };
  function sync(m: FakeInstance): FakeInstance {
    if (m.next && clock.now() >= m.next.at) {
      m.lifecycleState = m.next.state;
      m.next = undefined;
      if (m.lifecycleState === "TERMINATED") {
        goneAt.set(m.id, clock.now());
        // (its disk is still shown for some seconds, as if nothing were the matter with it)
        const disk = volumes.get(m.disk);
        if (disk) disk.goesAt = clock.now() + (next.diskStays ?? 0);
      }
    }
    return m;
  }
  /** Now, or after a while. */
  function become(m: FakeInstance, meanwhile: string, state: string, takes = 0): void {
    m.lifecycleState = meanwhile;
    m.next = { at: clock.now() + takes, state };
    if (takes === 0) sync(m);
  }
  const shown = (m: FakeInstance) => {
    const { asked: _, next: __, address: ___, disk: ____, ...rest } = sync(m);
    return { ...rest, compartmentId: key.compartment, region: key.region };
  };
  const putVolume = (v: Partial<FakeVolume> & { displayName: string }): FakeVolume => {
    const made: FakeVolume = {
      ...{ id: ocid("bootvolume"), freeformTags: {}, lifecycleState: "AVAILABLE", sizeInGBs: 47 },
      ...{ availabilityDomain: key.ads[0]!, timeCreated: new Date(clock.now()).toISOString(), readyAt: 0, filledAt: 0 },
      ...v,
    };
    volumes.set(made.id, made);
    return made;
  };
  /** The disks there are at this moment. */
  const there = (): FakeVolume[] => {
    for (const m of machines.values()) sync(m);
    for (const v of volumes.values()) if (v.goesAt !== undefined && clock.now() >= v.goesAt) volumes.delete(v.id);
    for (const v of volumes.values())
      if (v.lifecycleState === "PROVISIONING" && clock.now() >= v.readyAt) v.lifecycleState = "AVAILABLE";
    return [...volumes.values()];
  };
  const holderOf = (disk: string) =>
    [...machines.values()].map(sync).find((m) => m.disk === disk && m.lifecycleState !== "TERMINATED");
  const volumeShown = ({ readyAt: _, filledAt, goesAt: __, ...v }: FakeVolume) => ({
    ...{ ...v, compartmentId: key.compartment, isHydrated: clock.now() >= filledAt },
  });
  const cores = (family: string) =>
    [...machines.values()]
      .map(sync)
      .filter((m) => m.shape.includes(`.${family.toUpperCase()}.`))
      .filter((m) => m.lifecycleState !== "TERMINATED" || clock.now() < (goneAt.get(m.id) ?? 0) + (next.countsOn ?? 0))
      .reduce((n, m) => n + m.shapeConfig.ocpus, 0);
  const limit = o.cores ?? 13;

  async function launch(req: Request, text: string): Promise<Response> {
    const token = req.headers.get("opc-retry-token") ?? "";
    if (next.tooMany) {
      next.tooMany--;
      return said(429, "TooManyRequests", "Too many requests for the tenant");
    }
    const before = next.forgetTokens ? undefined : tokens.get(token);
    if (before)
      return before.body === text
        ? json(shown(machines.get(before.id)!))
        : said(409, "InvalidatedRetryToken", "The retry token was used before, for something else.");
    const body = JSON.parse(text);
    if (body.compartmentId !== key.compartment || body.createVnicDetails?.subnetId !== key.subnet) return missing();
    const { ocpus } = body.shapeConfig;
    const family = body.shape.split(".")[2].toLowerCase();
    if (next.full?.includes(body.shape) || next.fullUnsaid?.includes(body.shape))
      return said(500, "InternalError", "Out of host capacity.");
    if (cores(family) + ocpus > limit)
      return said(400, "LimitExceeded", "Your resource creation limit has been reached. To unblock, please upgrade.");
    const { sourceType, imageId, bootVolumeId } = body.sourceDetails;
    const image = images.find((i) => i.id === imageId);
    let disk = sourceType === "bootVolume" ? there().find((v) => v.id === bootVolumeId) : undefined;
    if (!image && !disk) return missing();
    if (disk && (disk.lifecycleState !== "AVAILABLE" || holderOf(disk.id)))
      return said(409, "Conflict", "The boot volume is in use, or not there yet.");
    if (disk && disk.availabilityDomain !== body.availabilityDomain)
      return said(400, "InvalidParameter", "The boot volume is in another availability domain.");
    disk ??= putVolume({
      displayName: `${body.displayName} (Boot Volume)`,
      sizeInGBs: body.sourceDetails.bootVolumeSizeInGBs ?? 47,
      availabilityDomain: body.availabilityDomain,
    });
    const m: FakeInstance = {
      ...{ id: ocid("instance"), displayName: body.displayName, freeformTags: body.freeformTags ?? {} },
      ...{ lifecycleState: "PROVISIONING", shape: body.shape, shapeConfig: body.shapeConfig },
      ...{ availabilityDomain: body.availabilityDomain, timeCreated: new Date(clock.now()).toISOString() },
      ...{ address: "192.0.2.77", asked: body, disk: disk.id },
    };
    if (o.host) {
      const userData = Buffer.from(body.metadata.user_data, "base64").toString();
      const tags = Object.values(m.freeformTags);
      const from = image ? (o.plain ?? PLAIN) : disk.displayName;
      Object.assign(
        m,
        await o.host.create({
          ...{ name: m.displayName, tags, image: from, userData, key: body.metadata.ssh_authorized_keys },
          cloud: "oracle",
        }),
      );
    }
    machines.set(m.id, m);
    become(m, "PROVISIONING", "RUNNING", next.startTakes);
    if (token) tokens.set(token, { id: m.id, body: text });
    return json({ ...shown(m), lifecycleState: "PROVISIONING" });
  }

  async function answer(req: Request, url: URL, text: string): Promise<Response> {
    const [, version, what, id] = url.pathname.split("/");
    const inOurs = url.searchParams.get("compartmentId") === key.compartment;
    if (version === "20190729") {
      const [, , , , , name, sub] = url.pathname.split("/");
      if (sub !== "resourceAvailability") return missing();
      const family = name!.split("-")[1]!;
      if (family === "e6" || next.none?.includes(family)) return json({ used: 0, available: 0 });
      if (name!.includes("memory")) return json({ used: 0, available: 208 });
      return json({ used: cores(family), available: Math.max(0, limit - cores(family)) });
    }
    if (version !== "20160918") return missing();
    if (what === "computeCapacityReports") {
      const body = JSON.parse(text);
      if (body.compartmentId !== key.tenancy) return missing();
      return json({
        ...body,
        shapeAvailabilities: body.shapeAvailabilities.map((s: { instanceShape: string }) => ({
          ...s,
          availabilityStatus:
            next.full?.includes(s.instanceShape) || next.fullAd === body.availabilityDomain
              ? "OUT_OF_HOST_CAPACITY"
              : "AVAILABLE",
        })),
      });
    }
    if (what === "subnets") return id === key.subnet ? json({ id, lifecycleState: "AVAILABLE" }) : missing();
    if (what === "vnicAttachments") {
      const m = machines.get(url.searchParams.get("instanceId") ?? "");
      if (!inOurs || !m) return missing();
      return json(sync(m).lifecycleState === "PROVISIONING" ? [] : [{ vnicId: `vnic-${m.id}`, instanceId: m.id }]);
    }
    if (what === "vnics") {
      const m = machines.get(id!.replace(/^vnic-/, ""));
      return m ? json({ id, publicIp: m.address, privateIp: "10.77.0.9" }) : missing();
    }
    if (what === "images") {
      const all = url.searchParams.get("operatingSystem")
        ? images.filter((i) => i.displayName.startsWith("Canonical-Ubuntu-24.04"))
        : images;
      return inOurs && !id && req.method === "GET" ? paged(url, all) : missing();
    }
    if (what === "bootVolumeAttachments") {
      if (!inOurs || !url.searchParams.get("availabilityDomain")) return missing();
      const of = url.searchParams.get("instanceId");
      const all = [...machines.values()].map(sync).filter((m) => m.disk && (!of || m.id === of));
      return paged(
        url,
        all.map((m) => ({
          ...{ id: `attachment-${m.id}`, instanceId: m.id, bootVolumeId: m.disk },
          lifecycleState: m.lifecycleState === "TERMINATED" ? "DETACHED" : "ATTACHED",
        })),
      );
    }
    if (what === "bootVolumes") {
      if (!id && req.method === "GET")
        return inOurs && url.searchParams.get("availabilityDomain")
          ? paged(
              url,
              there()
                .filter((v) => v.availabilityDomain === url.searchParams.get("availabilityDomain"))
                .map(volumeShown),
            )
          : missing();
      if (!id) {
        if (next.tooMany) {
          next.tooMany--;
          return said(429, "TooManyRequests", "Too many requests for the tenant");
        }
        const token = req.headers.get("opc-retry-token") ?? "";
        const before = tokens.get(token);
        if (before) return json(volumeShown(volumes.get(before.id)!));
        const body = JSON.parse(text);
        const source = there().find((v) => v.id === body.sourceDetails?.id);
        if (!source || body.compartmentId !== key.compartment) return missing();
        if (next.noCopies) return said(400, "LimitExceeded", "The limit for volumes was reached.");
        const holder = holderOf(source.id);
        if (holder) await o.host?.save(holder.displayName, body.displayName);
        const { displayName, freeformTags } = body;
        if ((body.sizeInGBs ?? source.sizeInGBs) < source.sizeInGBs)
          return said(400, "InvalidParameter", "A copy can't be smaller than its source.");
        const v = putVolume({ displayName, freeformTags, sizeInGBs: body.sizeInGBs ?? source.sizeInGBs });
        v.availabilityDomain = body.availabilityDomain;
        v.readyAt = clock.now() + (next.copyTakes ?? 0);
        v.filledAt = v.readyAt + 60_000;
        v.lifecycleState = "PROVISIONING";
        if (token) tokens.set(token, { id: v.id, body: text });
        return json(volumeShown(v));
      }
      const v = there().find((x) => x.id === id);
      if (!v) return missing();
      if (req.method === "PUT") return json(volumeShown(Object.assign(v, JSON.parse(text))));
      if (req.method === "DELETE") {
        if (holderOf(v.id)) return said(409, "IncorrectState", "The boot volume is attached.");
        volumes.delete(v.id);
        return empty();
      }
      return json(volumeShown(v));
    }
    if (what !== "instances") return missing();
    if (!id && req.method === "GET") return inOurs ? paged(url, [...machines.values()].map(shown)) : missing();
    if (!id) return launch(req, text);
    const m = machines.get(id);
    if (!m) return missing();
    if (req.method === "GET") return json(shown(m));
    if (req.method === "DELETE") {
      if (/TERMINAT/.test(sync(m).lifecycleState)) return empty(); // (seen on 29 Dec 2026: no error, going or gone)
      become(m, "TERMINATING", "TERMINATED", next.goingTakes);
      await o.host?.remove(m.displayName);
      return empty();
    }
    if (/STOP$/.test(url.searchParams.get("action") ?? "")) {
      if (sync(m).lifecycleState !== "RUNNING")
        return said(409, "IncorrectState", `The instance is ${m.lifecycleState}.`);
      await o.host?.off(m.displayName);
      become(m, "STOPPING", "STOPPED");
      return json(shown(m));
    }
    return missing();
  }

  /** Whether it is signed as Oracle wants it, by a key it knows. */
  function isSigned(req: Request, url: URL, text: string): boolean {
    const by = req.headers.get("authorization")?.match(/^Signature (.*)$/)?.[1];
    if (!by) return false;
    const p = Object.fromEntries([...by.matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, v])) as Record<
      string,
      string
    >;
    const [tenancy, user, fingerprint = ""] = (p.keyId ?? "").split("/");
    const known = keys.get(fingerprint);
    if (tenancy !== key.tenancy || user !== key.user || !known || p.algorithm !== "rsa-sha256") return false;
    const names = (p.headers ?? "").split(" ");
    const need = ["x-date", "(request-target)", "host"];
    if (/POST|PUT/.test(req.method)) need.push("content-length", "content-type", "x-content-sha256");
    if (need.some((n) => !names.includes(n))) return false;
    if (Math.abs(Date.now() - Date.parse(req.headers.get("x-date") ?? "")) > 5 * 60_000) return false;
    if (/POST|PUT/.test(req.method)) {
      if (req.headers.get("x-content-sha256") !== createHash("sha256").update(text).digest("base64")) return false;
      if (req.headers.get("content-length") !== `${Buffer.byteLength(text)}`) return false;
    }
    const target = `${req.method.toLowerCase()} ${url.pathname}${url.search}`;
    const what = names.map((n) => `${n}: ${n === "(request-target)" ? target : req.headers.get(n)}`).join("\n");
    return createVerify("RSA-SHA256")
      .update(what)
      .verify(known, p.signature ?? "", "base64");
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const call = `${req.method} ${url.pathname.replace(/^\/\d+/, "")}${decodeURIComponent(url.search)}`;
      if (next.portal) return new Response("<title>Hotel</title>", { headers: { "content-type": "text/html" } });
      const text = await req.text();
      calls.push(call);
      if (!isSigned(req, url, text) || next.unknownKey) {
        if (next.unknownKey) next.unknownKey--;
        return said(401, "NotAuthenticated", "The required information to complete authentication was not provided.");
      }
      if (next.deny?.some((path) => call.startsWith(path))) return missing();
      const res = await answer(req, url, text);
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
    /** What heatpipe keeps in the keychain for such an account. */
    token: JSON.stringify(key),
    key,
    keys,
    machines,
    images,
    volumes,
    /** The names of the disks there are at this moment. */
    disks: () => there().map((v) => v.displayName),
    calls,
    next,
    hooks,
    named: (name: string) => [...machines.values()].map(sync).find((m) => m.displayName === name) ?? null,
    /** Puts a machine there that nobody asked this fake for. */
    plant(m: Partial<FakeInstance> & { displayName: string }): FakeInstance {
      const made: FakeInstance = {
        ...{ id: ocid("instance"), freeformTags: {}, lifecycleState: "RUNNING", shape: "VM.Standard.E4.Flex" },
        ...{ shapeConfig: { ocpus: 0, memoryInGBs: 1 }, availabilityDomain: key.ads[0]!, address: "192.0.2.78" },
        ...{ timeCreated: new Date(clock.now()).toISOString(), asked: {}, disk: "" },
        ...m,
      };
      machines.set(made.id, made);
      return made;
    },
    stop: () => void server.stop(true),
  };
}
export type FakeOracle = ReturnType<typeof fakeOracle>;
