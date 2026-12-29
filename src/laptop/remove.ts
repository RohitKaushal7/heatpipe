import { times } from "../shared/times.ts";
import { type CloudMachine, CloudRefused, CloudUnreachable } from "./cloud.ts";
import type { Tools } from "./make.ts";
import { type MachineEntry, type Seen, verdict } from "./rules.ts";

// The only code that deletes anything in a cloud. The account may hold other people's machines and production, and its token
// can delete all of them: so nothing is deleted that isn't in heatpipe's record and doesn't match it.

/** A match this recent may stand in for a new one when there is no time to look. */
const RECENT = 60_000;

const matches = (e: MachineEntry, m: CloudMachine) =>
  m.name === e.name && m.tags.includes(e.tag) && (e.id === null || m.id === e.id);

/** fading: it is just being deleted. Oracle says so; DigitalOcean shows such a machine with no tags at all, for about 8 seconds. That
 * isn't a match, so nothing is done to it. */
export type Look = Seen["cloud"] | "mismatch" | "fading";
/** Asks the cloud about a machine and notes what it says. An entry without an id is looked for by its name and tag. */
export async function lookAt(e: MachineEntry, d: Tools): Promise<Look> {
  let m: CloudMachine | null;
  try {
    m = e.id ? await d.cloud.get(e.id) : ((await d.cloud.list(e.tag)).find((x) => x.name === e.name) ?? null);
  } catch (error) {
    if (error instanceof CloudRefused && (error.status === 401 || error.status === 403)) return "denied";
    if (error instanceof CloudUnreachable || error instanceof CloudRefused) return "unreachable";
    throw error;
  }
  if (!m) return "absent";
  if (!matches(e, m)) {
    const now = d.clock.now();
    const isBare = m.name === e.name && m.id === e.id && m.tags.length === 0;
    const bareAt = isBare ? (e.bareAt ?? now) : null;
    d.db.changeMachine(e.name, { matchedAt: null, bareAt });
    // (longer than that, and somebody has taken the tags away)
    return bareAt !== null && Math.abs(now - bareAt) < times().unanswered ? "fading" : "mismatch";
  }
  if (m.status === "going") {
    d.db.changeMachine(e.name, { id: m.id, matchedAt: null, bareAt: e.bareAt ?? d.clock.now() });
    return "fading";
  }
  const now = d.clock.now();
  d.db.changeMachine(e.name, { id: m.id, address: m.address ?? e.address, matchedAt: now, bareAt: null });
  if (m.status !== "off" && m.status !== "archive") return "on";
  // Where one has to be stopped from outside to be off, that ends the bill. It did it by itself an hour after it last heard of us, or before.
  if (!d.cloud.seesOff && !e.paidUntil)
    d.db.changeMachine(e.name, { paidUntil: Math.min(now, (e.heard?.at ?? now) + times().lost + times().unanswered) });
  return "off";
}

export type Removed =
  | "gone"
  /** The delete is sent, and not confirmed yet. The record says "maybe" from now on. */
  | "asked"
  /** The same, but the cloud's answer to it was lost. */
  | "unsure"
  | "mismatch"
  | "refused"
  /** Nothing was sent. */
  | "unreachable"
  | "denied"
  /** The cloud knows no such machine, but it answers. */
  | "astray";

export async function removeMachine(
  name: string,
  d: Tools,
  /** `answers`: its runner does, at this moment. */
  o: { why: string; trustRecentMatch?: boolean; answers?: boolean },
): Promise<Removed> {
  const e = d.db.machine(name);
  if (!e) throw new Error(`${name} isn't in heatpipe's record, so heatpipe won't delete it`);
  if (o.trustRecentMatch) {
    const recent = e.matchedAt !== null && Math.abs(d.clock.now() - e.matchedAt) < RECENT;
    if (!e.id || !recent) return "unreachable";
    const sent = d.cloud.remove(e.id); // (before anything else: there is a tenth of a second)
    sent.catch(() => {});
    d.db.changeMachine(name, { state: "maybe" });
    return sent.then(
      () => "asked",
      () => "unsure",
    );
  }

  const seen = await lookAt(e, d);
  if (seen === "mismatch" || seen === "unreachable" || seen === "denied") return seen;
  if (seen === "fading") {
    d.db.changeMachine(name, { state: "maybe" });
    return "asked"; // (by whoever it was)
  }
  if (seen === "absent") return o.answers ? "astray" : dropIfGone(e, d, o.why);
  const { id } = d.db.machine(name)!;
  // A machine in the middle of something is refused for a moment.
  for (const until = d.clock.now() + RECENT; ; await d.clock.sleep(5000)) {
    try {
      await d.cloud.remove(id!);
      break;
    } catch (error) {
      if (error instanceof CloudUnreachable) {
        d.db.changeMachine(name, { state: "maybe" });
        return "unsure";
      }
      if (!(error instanceof CloudRefused)) throw error;
      if (error.status === 422 && d.clock.now() < until) continue;
      d.db.changeMachine(name, { refused: error.message });
      return "refused";
    }
  }
  for (const until = d.clock.now() + RECENT; ; await d.clock.sleep(2000)) {
    const still = await d.cloud.get(id!).catch(() => "unknown");
    if (still === null) {
      d.db.dropMachine(name, o.why, d.clock.now());
      return "gone";
    }
    if (d.clock.now() >= until) {
      d.db.changeMachine(name, { state: "maybe" });
      return "asked";
    }
  }
}

/** The cloud has no such machine. One made a moment ago may only not be listed yet. */
function dropIfGone(e: MachineEntry, d: Tools, why: string): Removed {
  const seen = { cloud: "absent", runner: null, silentFor: Number.POSITIVE_INFINITY, imageReady: false } as const;
  if (verdict(e, seen, d.clock.now(), { idle: times().idle, grace: 0 }) !== "forget") {
    d.db.changeMachine(e.name, { state: "maybe" });
    return "asked";
  }
  d.db.dropMachine(e.name, why, d.clock.now());
  return "gone";
}

export type LeftDisk = { id: string; name: string; bytes: number; isSaved: boolean };
/** Disks of this laptop's that cost money and that nothing will ever use or delete: of machines that are gone for a while, as when somebody
 * deletes one in the cloud's own pages, and saved ones that the record doesn't know. */
export async function leftDisks(d: Tools, tag: string): Promise<LeftDisk[]> {
  const known = new Set(d.db.images().map((i) => i.name));
  return (await d.cloud.idleDisks()).filter((disk) => {
    if (disk.isSaved) return disk.name.startsWith(`${tag}-`) && !known.has(disk.name);
    const gone = d.db.machine(disk.name) ? null : d.db.gone(disk.name);
    return gone !== null && Math.abs(d.clock.now() - gone.at) >= 10 * 60_000; // (with most it takes a minute)
  });
}
/** Because a person said so, by its name. */
export async function removeLeftDisk(name: string, d: Tools, tag: string): Promise<boolean> {
  const all = (await leftDisks(d, tag)).filter((x) => x.name === name);
  for (const { id } of all) await d.cloud.removeDisk(id);
  return all.length > 0;
}

export async function removeImage(name: string, d: Tools): Promise<"gone" | "mismatch" | "unreachable" | "refused"> {
  const e = d.db.images().find((i) => i.name === name);
  if (!e) throw new Error(`${name} isn't in heatpipe's record, so heatpipe won't delete it`);
  try {
    const there = (await d.cloud.images()).find((i) => (e.id ? i.id === e.id : i.name === e.name));
    if (there && there.name !== e.name) return "mismatch";
    if (there) await d.cloud.removeImage(there.id);
    d.db.dropImage(name, d.clock.now());
    return "gone";
  } catch (error) {
    if (error instanceof CloudUnreachable) return "unreachable";
    if (error instanceof CloudRefused) return "refused";
    throw error;
  }
}
