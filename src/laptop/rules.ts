import { times } from "../shared/times.ts";

/** A machine heatpipe made or is about to make, as the laptop remembers it. */
export type MachineEntry = {
  name: string;
  account: string;
  /** This laptop's own tag, which the cloud's machine has to have. */
  tag: string;
  /** The cloud's, once it has answered. */
  id: string | null;
  address: string | null;
  hostKey: string;
  size: string;
  /** Dollars an hour. */
  price: number;
  region: string;
  madeAt: number;
  /** maybe: nobody wants it and it may still be there, because the answer to "create" or to "delete" was lost, or it was deleted
   * before the cloud listed it. It is deleted should it turn up. */
  state: "starting" | "up" | "saving" | "maybe";
  /** What its runner said last. */
  heard: { at: number; inUse: boolean; usedAt: number } | null;
  savingAt: number | null;
  /** The image it is being saved as. */
  image: string | null;
  /** When the cloud's name, id and tag last matched this entry. */
  matchedAt: number | null;
  /** Since when the cloud shows it on its way out: it says so, or shows it with no tags at all. */
  bareAt?: number | null;
  /** Until when it is paid for, if it was stopped before it is deleted, and that ends the bill: at the latest, since nobody saw it. */
  paidUntil?: number;
  /** Why the cloud refused to delete it. */
  refused: string | null;
  /** When its runner first answered. Missing for those from before heatpipe kept this, as the rest here. */
  readyAt?: number;
  /** What it was started from: a saved image, or the cloud's plain system. */
  from?: "image" | "plain";
  cpus?: number;
  /** In bytes. */
  memory?: number;
};

const isThere = (e: MachineEntry) => e.state === "up" || e.state === "starting";
/** Whether it was made because others were full: it is there while an older one of its account is, that could still take commands. Not kept
 * anywhere, but told from the record each time, so that the daemon and the check can't disagree, and nothing has to be changed when the
 * first one goes: the oldest that is left has its place then. `maxRun`: how long a run may take there, in ms. */
export function isExtra(e: MachineEntry, all: MachineEntry[], o: { now: number; maxRun: number }): boolean {
  const isOlder = (x: MachineEntry) => x.madeAt < e.madeAt || (x.madeAt === e.madeAt && x.name < e.name);
  // (one that is too old for another run only finishes what it has, and the next was made to take over)
  const takes = (x: MachineEntry) => {
    const age = o.now - x.madeAt;
    // (nor does a command go to one that is silent, or can't be deleted. How long it is silent is told by the other's last word: so it
    // is the same whoever asks, and also when nobody has listened for a while)
    const isSilent = e.heard !== null && x.heard !== null && e.heard.at - x.heard.at >= times().unanswered;
    return !x.refused && !isSilent && (age < times().young || age + o.maxRun <= times().oldAge);
  };
  return (
    isThere(e) && all.some((x) => x.account === e.account && x.name !== e.name && isThere(x) && isOlder(x) && takes(x))
  );
}

/** What is known about a machine at this moment. */
export type Seen = {
  /** denied: it doesn't accept the token. */
  cloud: "on" | "off" | "absent" | "unreachable" | "denied";
  /** Its runner's answer, if it gave one. It counts the idle time itself, so the laptop's clock doesn't matter. */
  runner: { inUse: boolean; idleFor: number } | null;
  /** The machine itself let us in, with its own host key, though its runner doesn't answer yet: it is being set up, which can take
   * minutes. */
  letIn?: boolean;
  /** How long the runner has been asked in vain, with a network. */
  silentFor: number;
  imageReady: boolean;
};

/** When a machine may be deleted. The daemon and the separate check both go by this and by nothing else. */
export function verdict(
  e: MachineEntry,
  seen: Seen,
  now: number,
  o: { idle: number; grace: number },
): "keep" | "delete" | "forget" {
  const t = times();
  // A time that lies ahead means the clock was set back: then only the silence says how long it has been.
  const since = (at: number) => (now >= at ? now - at : seen.silentFor);
  const over = (at: number, limit: number) => (since(at) >= limit + o.grace ? "delete" : "keep");

  if (seen.cloud === "unreachable" || seen.cloud === "denied") return "keep";
  if (seen.cloud === "absent") {
    // Seen on its way out before, and gone now: then nothing is left to wait for.
    if (e.bareAt && !seen.runner) return "forget";
    // One that answers is there, whatever the cloud says: the token must be another team's.
    if (seen.runner || seen.letIn || (e.state === "up" && seen.silentFor < t.unknown)) return "keep";
    // A machine just made may not be in the cloud's lists yet.
    return since(e.madeAt) < (e.id === null && e.state === "maybe" ? t.maybe : t.unanswered) ? "keep" : "forget";
  }
  if (e.state === "maybe") return "delete";
  if (e.state === "saving") return seen.imageReady ? "delete" : over(e.savingAt ?? e.madeAt, t.saving);
  if (seen.cloud === "off") return "delete";
  if (seen.runner) return !seen.runner.inUse && seen.runner.idleFor >= o.idle + o.grace ? "delete" : "keep";
  if (seen.silentFor < t.unanswered) return "keep";
  if (!e.heard) return over(e.madeAt, t.starting);
  return e.heard.inUse ? over(e.heard.at, t.lost) : over(e.heard.usedAt, o.idle);
}
