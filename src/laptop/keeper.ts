import type { Load, Use } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";
import { offered } from "./choose.ts";
import { type Cloud, type CloudMachine, CloudRefused, type Size } from "./cloud.ts";
import { type CloudAccount, moreOf } from "./config.ts";
import { IMAGE_PRICE } from "./db.ts";
import { imageName, isWorthSaving, pickImage, tendImages } from "./images.ts";
import { type Fresh, makeMachine, type Tools } from "./make.ts";
import { GOING } from "./messages.ts";
import { type LeftDisk, type Look, leftDisks, lookAt, removeImage, removeLeftDisk, removeMachine } from "./remove.ts";
import { isExtra, type MachineEntry, verdict } from "./rules.ts";

/** A machine whose runner answers, and the connection to it. */
export type Reached = {
  readonly name: string;
  readonly socket: string;
  /** What the runner said last. */
  readonly use: Use | null;
  /** How long ago that was, in ms. */
  readonly useAge?: number;
  /** How long it hasn't answered, in ms. 0 while it does. */
  readonly silentFor: number;
  ask(): Promise<Use | null>;
  close(): Promise<boolean>;
  reopen(): Promise<void>;
  prepareSave(): Promise<void>;
  update(): Promise<void>;
  off(): Promise<void>;
  stop(): void;
};
export type KeeperTools = Tools & {
  /** This laptop's own tag. */
  tag: string;
  /** The ids of the SSH keys that may log in, as this cloud has them. */
  keys(cloud: Cloud): Promise<string[]>;
  fresh(): Promise<Fresh>;
  /** Resolves once the machine is set up and its runner answers, however long that takes. `letIn` is called as soon as the machine
   * itself has let us in, which proves that it is there. */
  reach(
    e: MachineEntry,
    giveUp: AbortSignal,
    now: () => { idle: number; closing: boolean },
    letIn: () => void,
  ): Promise<Reached>;
  /** A command is there that needs this machine, whether the machine knows it yet or not. */
  isWaitedFor(name: string): boolean;
  /** The person has turned heatpipe off. */
  isOff?(): boolean;
  /** For the person, whatever they are looking at. */
  notify(title: string, text: string): void;
};
export type Down = {
  ok: boolean;
  message: string;
  /** Something is running on it. */
  busy?: boolean;
  /** Which one it is about. */
  machine?: string;
  /** It has this laptop's tag, but heatpipe has no record of it. */
  stray?: boolean;
};
export type AccountStatus = {
  account: string;
  machines: {
    name: string;
    size: string;
    madeAt: number;
    state: string;
    why: string;
    goesAt: number | null;
    readyAt?: number;
    cpus?: number;
    /** In bytes. */
    memory?: number;
    /** What its runner says of it, while it answers. */
    load?: Load;
    runs?: Use["runs"];
    /** How long it hasn't answered, in ms. Then the two above are what it said last. */
    silentFor?: number;
    /** It is there because the first one was full, and goes sooner. */
    extra?: boolean;
  }[];
  strays: string[];
  spent: number;
  limit: number;
  /** After how long without use a machine goes. */
  idleMinutes?: number;
  /** The size of the next machine, as the cloud calls it, and how long a run may take. */
  size?: string;
  maxRunHours?: number;
  /** For someone who goes on looking: the sizes that heatpipe offers, up to that one. Memory in bytes, dollars an hour. */
  sizes?: { slug: string; cpus: number; memory: number; price: number }[];
  /** What the next machine starts from. */
  image: { madeAt: number; bytes: number } | null;
  needsYou: string[];
};
export type Keeper = ReturnType<typeof makeKeeper>;

/** A machine that was made and never came up. */
class NoAnswerError extends Error {}
/** There can't be one more machine at this moment, for the reason it says. */
export class NotNowError extends Error {}

/** While nothing is wrong, the cloud is asked this often whether it still knows the machine. More recent than the minute that
 * the sleep signal relies on. */
const LOOK = 45_000;
const LOOK_AGAIN = 10_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NEW_TOKEN = "Run heatpipe init for a new token.";
const dollars = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const aboutDisk = (x: LeftDisk) =>
  `${x.isSaved ? `The saved disk ${x.name} isn't in the record` : `The disk of ${x.name} is still there, though its machine is gone`}. It costs up to ${dollars((x.bytes / 1e9) * IMAGE_PRICE)} a month.`;

/** One account's machine: there when a command needs it, and gone when none does. */
export function makeKeeper(settings: CloudAccount, tools: KeeperTools) {
  const [a, d] = [{ ...settings }, { ...tools }]; // (both can be renewed)
  const reached = new Map<string, Reached>();
  /** On their way to being reached. */
  const bringing = new Map<string, Promise<void>>();
  /** When a machine last let us in that is on its way to being reached: it is there, though it can take minutes until its runner answers. For
   * as long as that goes on it is now, and one try is followed by another. As d.clock.steady() counts. */
  const inside = new Map<string, number>();
  const hasLetIn = (name: string) =>
    d.clock.steady() - (inside.get(name) ?? Number.NEGATIVE_INFINITY) < times().unanswered;
  /** About to go: no command gets them any more. */
  const closing = new Set<string>();
  /** The cloud had them once, and not any more when it was last asked. */
  const absent = new Set<string>();
  /** The cloud's word on a machine makes no sense since then: it seems not to be our account any more. */
  const oddSince = new Map<string, number>();
  /** When a machine was told to go off. One that still answers has not done it, as when its cloud didn't hear of it. */
  const toldOff = new Map<string, number>();
  /** A person has asked to delete them. */
  const sentAway = new Set<string>();
  /** What is wrong with the token, if anything. */
  let trouble: string | null = null;
  const lookedAt = new Map<string, number>();
  const triedAt = new Map<string, number>();
  const notedAt = new Map<string, number>();
  const heardAt = new Map<string, number>();
  /** When each was first looked after, as d.clock.steady() counts. */
  const knownSince = new Map<string, number>();
  let cutOffAt = Number.NEGATIVE_INFINITY; // when the cloud last couldn't be reached, counted the same way
  /** The machine that is being made, and what to tell those who wait for it. */
  let making: { done: Promise<void>; line: Promise<string> } | null = null;
  /** Those that were made from the cloud's plain system, which takes minutes. */
  const fromPlain = new Set<string>();
  const updated = new Set<string>();
  let tendedAt = Number.NEGATIVE_INFINITY;
  let sizes: Size[] | null = null;
  let ticking = false;
  /** Whether it is there because the first one was full. */
  const isMore = (e: MachineEntry) => isExtra(e, entries(), { now: now(), maxRun: a.maxRunHours * 60 * MINUTE });
  /** After how long without use it goes, in ms. */
  const idle = (name: string) => {
    const e = d.db.machine(name);
    return (e && isMore(e) ? moreOf(a).extraIdleMinutes : a.idleMinutes) * times().minute;
  };
  /** The same for a machine that answers. It isn't kept for the next command when there will be none. */
  const idleNow = (name: string) => (d.isOff?.() ? 0 : idle(name));
  const page = (e: MachineEntry) => d.cloud.page(e.id ?? "");
  const now = () => d.clock.now();
  const ago = (at: number | undefined) => (at === undefined ? Number.POSITIVE_INFINITY : Math.abs(now() - at));
  const entries = () => d.db.machines(a.name);

  const isWanted = (e: MachineEntry | null) => e !== null && (e.state === "up" || e.state === "starting");
  const isClosing = (name: string) => closing.has(name) || !isWanted(d.db.machine(name));

  /** Whether a command that may take so long can have it, or soon. */
  function isUsable(name: string, maxMs?: number): boolean {
    const e = d.db.machine(name);
    if (!e || !isWanted(e) || e.refused || closing.has(name) || absent.has(name) || !lasts(e, maxMs)) return false;
    const r = reached.get(name);
    return r ? r.silentFor < times().unanswered : bringing.has(name);
  }
  /** One that is too old wouldn't live to see the end. */
  function lasts(e: MachineEntry, maxMs: number | undefined): boolean {
    const age = now() - e.madeAt;
    return maxMs === undefined || age < times().young || age + maxMs <= times().oldAge;
  }
  function usable(maxMs: number): MachineEntry | null {
    return (
      entries()
        .filter((e) => isUsable(e.name, maxMs))
        .at(0) ?? null // (the oldest: so an extra one runs empty by itself)
    );
  }

  function refuse(): void {
    if (trouble && entries().length > 0)
      throw new Error(
        `heatpipe won't start another machine, because it can't manage the existing one: ${trouble}. ${NEW_TOKEN}`,
      );
    const stuck = entries().find((e) => e.refused);
    if (stuck)
      throw new Error(
        `${stuck.name} can't be deleted: ${stuck.refused}. It still costs money. Delete it at ${page(stuck)}, or run heatpipe init for a new token. Until then, heatpipe won't start another machine.`,
      );
    const spent = d.db.spent(a.name, now());
    if (spent >= a.monthlyLimit)
      throw new Error(
        `The monthly limit of ${dollars(a.monthlyLimit)} for "${a.name}" is reached, so heatpipe won't start a machine. To continue, raise monthly_limit in heatpipe's config.toml.`,
      );
  }
  function warn(say: (line: string) => void): void {
    if (trouble && d.db.sayOnce(`trouble ${a.name} ${new Date(now()).toDateString()}`))
      say(`the machine can't be deleted: ${trouble}. ${NEW_TOKEN}`);
    const spent = d.db.spent(a.name, now());
    if (spent < 0.8 * a.monthlyLimit) return;
    if (d.db.sayOnce(`limit ${a.name} ${new Date(now()).toDateString()}`))
      say(`you have spent $${spent.toFixed(2)} of the monthly limit of ${dollars(a.monthlyLimit)} for "${a.name}"`);
  }

  let keys: Promise<string[]> | null = null;
  function keyIds(): Promise<string[]> {
    keys ??= d.keys(d.cloud);
    keys.catch(() => {
      keys = null;
    });
    return keys;
  }
  /** The disk of the next machine, in GB, as far as it is known. */
  const diskNow = () => sizes?.find((s) => s.slug === a.size)?.disk;
  /** `isMore`: there is one already, so it isn't waited for that to go. */
  function make(isMore = false): { done: Promise<void>; line: Promise<string> } {
    const late = Promise.withResolvers<boolean>();
    const from = (async () => {
      sizes ??= await d.cloud.sizes();
      const size = sizes.find((s) => s.slug === a.size && s.regions.includes(a.region));
      if (!size) throw new Error(`${d.cloud.title} doesn't offer the machine size ${a.size} in ${a.region}.`);
      await d.cloud.room(size.slug, d.tag, () => {
        if (isMore) throw new NotNowError(`There is no room for another machine in "${a.name}" at the moment.`);
        late.resolve(true);
      });
      late.resolve(false);
      // (only now: while it was waited for, the machine before may have been saved)
      return { size, ...(await pickImage(d, a.name, { size, region: a.region })) };
    })();
    from.catch(() => late.resolve(false));
    const done = from.then(async ({ size, id }) => {
      const image = id ?? (process.env.HEATPIPE_PLAIN_IMAGE || (await d.cloud.plain()));
      const about = { account: a.name, tag: d.tag, size, region: a.region, from: id ? "image" : "plain" } as const;
      const want = { ...about, image, keys: await keyIds(), fresh: d.fresh };
      const e = await makeMachine(d, want);
      if (!id) fromPlain.add(e.name);
      await bring(e.name).catch((error) => {
        // The next machine starts from the image before, or from plain Ubuntu.
        const from = error instanceof NoAnswerError && d.db.images(a.name).find((i) => i.id === id);
        if (from) d.db.changeImage(from.name, { bad: true });
        throw error;
      });
    });
    const line = late.promise.then(async (isLate) => {
      if (isLate)
        return "waiting until the previous machine is deleted, then starting a new one, which takes about 2 minutes";
      const { id, tooLarge } = await from;
      const what = isMore ? "another machine" : "a machine";
      if (id) return `starting ${what}, which takes about a minute`;
      const why = tooLarge ? `the saved image doesn't fit on the disk of ${a.size}, so heatpipe is ` : "";
      return `${why}starting ${what} and setting it up, which takes about 3 minutes`;
    });
    return { done, line };
  }
  /** From now on this is the one that is being made. */
  function begin(mine: NonNullable<typeof making>): void {
    making = mine;
    mine.line.catch(() => {});
    mine.done
      .finally(() => {
        if (making === mine) making = null;
      })
      .catch(() => {});
  }

  /** Follows a machine until its runner answers. Whether it may go meanwhile isn't decided here. */
  function bring(name: string): Promise<void> {
    const there = bringing.get(name);
    if (there) return there;
    if (!knownSince.has(name)) knownSince.set(name, d.clock.steady());
    const work = (async () => {
      const start = now();
      const giveUp = new AbortController();
      const late = () => now() - start > times().starting;
      const failed = () =>
        new NoAnswerError(
          `The machine didn't answer within ${Math.round(times().starting / MINUTE)} minutes. It has been deleted. Try again.`,
        );
      const stillWanted = (): MachineEntry => {
        const e = d.db.machine(name);
        const byPerson = sentAway.has(name) || (e && !isWanted(e));
        if (e && !byPerson) return e;
        throw new Error(
          byPerson || d.db.gone(name)?.why === "asked to"
            ? "The machine was deleted with heatpipe down before it was ready. Try again."
            : "The machine disappeared before it was ready. Try again.",
        );
      };
      try {
        for (;;) {
          const e = stillWanted();
          if (e.state === "up" && e.address) break; // (from an earlier daemon; whether it is there, its runner says)
          const seen = await lookAt(e, d);
          if (seen === "on" && d.db.machine(name)?.address) break;
          if (seen === "off") throw new Error("The machine was switched off before it was ready. Try again.");
          // Asked for by a daemon that died before the cloud's answer: it may never have been made.
          if (seen === "absent" && now() - start >= times().unanswered)
            throw new Error("The machine doesn't exist. Try again.");
          if (late()) throw failed();
          await d.clock.sleep(2000);
        }
        let got = null as Reached | null;
        let error = null as Error | null;
        // (what it does alone when the laptop is away, and with a shell that is quiet, an extra one does as any other)
        const about = () => ({ idle: a.idleMinutes * times().minute, closing: isClosing(name) });
        d.reach(d.db.machine(name)!, giveUp.signal, about, () => void inside.set(name, Number.POSITIVE_INFINITY)).then(
          (r) => {
            if (giveUp.signal.aborted) r.stop();
            else got = r;
          },
          (e) => {
            error = e;
          },
        );
        try {
          while (!got) {
            if (error) throw error;
            stillWanted();
            if (late()) throw failed();
            await d.clock.sleep(250);
          }
          stillWanted();
        } catch (e) {
          got?.stop();
          throw e;
        }
        reached.set(name, got);
        const at = now();
        const { state, readyAt = state === "starting" ? at : undefined } = d.db.machine(name)!;
        d.db.changeMachine(name, { state: "up", readyAt, heard: { at, inUse: got.use?.inUse ?? false, usedAt: at } });
      } finally {
        if (!reached.has(name)) giveUp.abort();
      }
    })().finally(() => {
      bringing.delete(name);
      if (inside.has(name)) inside.set(name, d.clock.steady());
    });
    bringing.set(name, work);
    return work;
  }

  /** Takes over what the record holds from the daemon before this one. */
  function takeOver(): void {
    for (const e of entries()) {
      if (!knownSince.has(e.name)) knownSince.set(e.name, d.clock.steady());
      if (isWanted(e) && !e.refused && !reached.has(e.name) && !bringing.has(e.name)) bring(e.name).catch(() => {});
    }
  }
  takeOver();

  /** It is no more, by whoever's doing. */
  function forget(name: string): void {
    reached.get(name)?.stop();
    reached.delete(name);
    for (const m of [lookedAt, triedAt, notedAt, heardAt, oddSince, knownSince, inside, toldOff]) m.delete(name);
    for (const s of [closing, absent, sentAway]) s.delete(name);
  }

  async function lookAfter(name: string): Promise<void> {
    let e = d.db.machine(name);
    if (!e) return forget(name); // (the check was first)
    const r = reached.get(name);
    const answers = r && r.silentFor === 0 ? r.use : null;
    const inUse = answers !== null && (answers.inUse || answers.building || d.isWaitedFor(name));
    if (answers && (ago(heardAt.get(name)) >= LOOK_AGAIN || inUse !== e.heard?.inUse)) {
      heardAt.set(name, now());
      d.db.changeMachine(name, { heard: { at: now(), inUse, usedAt: now() - (inUse ? 0 : answers.idleFor) } });
    }

    const updates = answers?.holds.setup.updates;
    if (r && answers && !inUse && updates && !isMore(e) && !updated.has(name) && answers.idleFor >= times().quiet) {
      if (now() - Date.parse(updates) > times().updates) {
        updated.add(name);
        await r.update();
        return;
      }
    }

    let cloud: Look = "on";
    if (!answers || trouble || ago(e.matchedAt ?? undefined) > LOOK) {
      if (ago(lookedAt.get(name)) < LOOK_AGAIN) return;
      lookedAt.set(name, now());
      cloud = await lookAt(e, d);
      if (cloud === "unreachable") cutOffAt = d.clock.steady();
      if (cloud !== "absent" && cloud !== "fading") absent.delete(name);
      else if (e.matchedAt !== null || cloud === "fading") absent.add(name); // (one just made may not be listed yet)
      if (cloud === "fading") return; // (gone in a few seconds)
      const odd = await whatIsOdd(cloud, r);
      if (odd) return cantLookAfter(e, odd);
      if (cloud !== "unreachable" && cloud !== "absent") {
        oddSince.delete(name);
        trouble = null;
      }
    }
    if (cloud === "mismatch") return stuck(e, "its name or tag was changed in the cloud, so heatpipe leaves it alone");
    // One that never got an id may still turn up, whatever became of the process that asked for it.
    if (cloud === "absent" && !e.id && e.state !== "maybe" && now() - e.madeAt >= times().unanswered)
      d.db.changeMachine(name, { state: "maybe" });
    e = d.db.machine(name) ?? e;
    const seen = {
      cloud,
      runner: answers && { inUse, idleFor: inUse ? 0 : answers.idleFor },
      letIn: hasLetIn(name),
      // Without a network it isn't asked at all, and right after an outage it needs a moment.
      silentFor: Math.min(
        r ? r.silentFor : d.clock.steady() - (knownSince.get(name) ?? 0),
        d.clock.steady() - cutOffAt,
      ),
      imageReady: e.state === "saving" && d.db.images(a.name).some((i) => i.name === e.image && i.state === "ready"),
    };
    // (one that doesn't answer may have a run on it, so it has as long as ever)
    const what = verdict(e, seen, now(), { idle: answers ? idleNow(name) : idle(name), grace: 0 });
    if (what === "forget") {
      d.db.dropMachine(name, "the cloud doesn't know it any more", now());
      forget(name);
    } else if (what === "delete") await remove(e, seen.runner ? "idle" : cloud === "off" ? "off" : "silent");
  }

  /** Why the cloud's word on a machine can't be right, or can't be had. */
  async function whatIsOdd(cloud: Look, r: Reached | undefined): Promise<string | null> {
    if (cloud === "denied") return "the cloud no longer accepts heatpipe's token";
    // (asked now: what it said last may be from before it went)
    if (cloud === "absent" && r?.silentFor === 0 && (await r.ask()))
      return "the cloud says this machine doesn't exist, but the machine still answers. Is the token from a different team?";
    return null;
  }
  /** Nothing can be deleted then. So the person hears of it, and an idle machine is told to go off by itself: it goes on
   * costing the same, but the watcher can delete it, with a token of its own. */
  async function cantLookAfter(e: MachineEntry, why: string): Promise<void> {
    if (!oddSince.has(e.name)) oddSince.set(e.name, now());
    if (ago(oddSince.get(e.name)) < MINUTE) return; // (perhaps it is only going away at this moment)
    trouble = why;
    absent.delete(e.name);
    tell(e, why);
    const r = reached.get(e.name);
    const use = r?.silentFor === 0 && !d.isWaitedFor(e.name) ? r.use : null;
    if (!r || !use || use.inUse || use.building || use.idleFor < idle(e.name) || ago(toldOff.get(e.name)) < 2 * MINUTE)
      return;
    closing.add(e.name);
    if (!(await r.close().catch(() => false))) return void closing.delete(e.name);
    toldOff.set(e.name, now());
    await r.off().catch(() => {});
  }

  async function remove(e: MachineEntry, why: string): Promise<void> {
    if (e.refused && ago(triedAt.get(e.name)) < MINUTE) return;
    if (e.state === "maybe" && ago(triedAt.get(e.name)) < LOOK_AGAIN) return;
    triedAt.set(e.name, now());
    closing.add(e.name);
    const r = reached.get(e.name);
    // Agreed with the machine first: a run may have reached it a moment ago.
    const agreed = !r || r.silentFor > 0 || e.state === "maybe" || (await r.close().catch(() => false));
    if (!agreed) return void closing.delete(e.name);
    if (
      r?.use &&
      why === "idle" &&
      !isMore(e) &&
      isWorthSaving(r.use.holds, d.db.images(a.name), diskNow()) &&
      (await save(e, r))
    )
      return;
    const how = await removeMachine(e.name, d, { why });
    if (how === "gone") forget(e.name);
    else if (how === "mismatch") stuck(e, "its name or tag was changed in the cloud, so heatpipe leaves it alone");
    else if (how === "refused") {
      stuck(d.db.machine(e.name)!, d.db.machine(e.name)!.refused!);
      await r?.off().catch(() => {}); // (then the watcher can delete it, with a token of its own)
    } else if (how === "unreachable" || how === "denied") {
      closing.delete(e.name); // (nothing was sent, so it can be used again)
      await r?.reopen().catch(() => {});
    }
  }
  /** Has the cloud make an image of a machine that nothing uses any more. The machine goes when the image is there. False if it
   * came to nothing. */
  async function save(e: MachineEntry, r: Reached): Promise<boolean> {
    const { holds } = r.use!;
    const image = imageName(d.tag, now());
    if ((await lookAt(e, d)) !== "on") return false; // (before it is touched at all: is it still what we made?)
    let sent = false;
    try {
      await r.prepareSave();
      const minDisk = sizes?.find((s) => s.slug === e.size)?.disk ?? 0;
      const { region } = e;
      d.db.addImage({
        ...{ name: image, account: a.name, id: null, state: "saving", madeAt: now(), bytes: 0, minDisk, region, holds },
      });
      d.db.changeMachine(e.name, { state: "saving", savingAt: now(), image });
      // Switched off first: an image of a running machine may be of a moment that never was.
      if (d.cloud.seesOff) await r.off().catch(() => {});
      r.stop();
      reached.delete(e.name);
      if (!d.cloud.seesOff || !(await isOff(e, 30_000))) {
        await d.cloud.off(e.id!);
        if (!(await isOff(e, 60_000))) throw new Error("it doesn't shut down");
      }
      sent = true;
      await d.cloud.save(e.id!, image);
      return true;
    } catch (error) {
      // Without an answer it may well be on its way. If it isn't, the machine goes after a quarter of an hour, and the image's entry
      // after an hour.
      if (sent && !(error instanceof CloudRefused)) return true;
      console.error(`${e.name} isn't saved: ${(error as Error).message}`);
      if (d.db.images(a.name).some((i) => i.name === image)) d.db.dropImage(image);
      return false;
    }
  }
  async function isOff(e: MachineEntry, within: number): Promise<boolean> {
    for (const until = now() + within; ; await d.clock.sleep(1000)) {
      if ((await lookAt(e, d)) === "off") return true;
      if (now() >= until) return false;
    }
  }

  /** Only a person can help now. */
  function stuck(e: MachineEntry, why: string): void {
    if (e.refused !== why) d.db.changeMachine(e.name, { refused: why });
    tell(e, why);
  }
  function tell(e: MachineEntry, why: string): void {
    if (ago(notedAt.get(e.name)) < 60 * MINUTE) return;
    notedAt.set(e.name, now());
    d.notify("heatpipe can't delete a machine", `${e.name} costs ${dollars(e.price)} an hour. ${why}. ${page(e)}`);
  }

  /** Why a machine shouldn't be deleted unasked, or null. One that can't be asked is as it was when it last answered. */
  async function isBusy(name: string): Promise<{ use: Use | null; busy: string | null }> {
    const use = (await reached.get(name)?.ask()) ?? null;
    const inUse = (use ?? d.db.machine(name)?.heard)?.inUse;
    if (!inUse && !d.isWaitedFor(name) && d.db.openRuns(name).length === 0) return { use, busy: null };
    return {
      use,
      busy: use ? `${name} is in use.` : `${name} doesn't answer at the moment, but it was in use before.`,
    };
  }

  /** What the cloud listed last under this laptop's tag. `others`: the machines that weren't in the record. */
  let listed = { at: Number.NEGATIVE_INFINITY, others: [] as string[], disks: [] as LeftDisk[], isDenied: false };
  /** Whether one that the cloud lists was ours and is no more. Its list can be a moment behind what it says of the machine itself, and that is
   * what a machine was taken out of the record by. While it can't say, it is taken to be there. */
  const isGone = async (m: CloudMachine): Promise<boolean> =>
    d.db.gone(m.name) !== null && (await d.cloud.get(m.id).catch(() => m)) === null;
  /** The cloud's sizes, for someone who looks. */
  let offer = { at: Number.NEGATIVE_INFINITY, sizes: [] as Size[] };
  function smallerSizes(): AccountStatus["sizes"] {
    if (Math.abs(now() - offer.at) >= DAY) {
      offer.at = now(); // (nobody waits for it)
      const { cloud } = d;
      cloud.sizes().then(
        (sizes) => {
          if (cloud === d.cloud) offer.sizes = sizes;
        },
        () => {
          if (cloud === d.cloud) offer.at -= DAY - 60 * MINUTE; // (perhaps it was only the network: once more in an hour)
        },
      );
    }
    const here = offered(offer.sizes, a.region);
    const most = here.find((s) => s.slug === a.size)?.cpus ?? 0;
    const fits = here.filter((s) => s.cpus <= most);
    if (fits.length === 0) return undefined;
    return fits.map(({ slug, cpus, memory, price }) => ({ slug, cpus, memory: memory * 2 ** 20, price }));
  }

  const self = {
    account: a,
    /** A machine whose runner answers. `say` hears what takes long. */
    async need(o: { maxMs: number; say(line: string): void }): Promise<Reached> {
      let told = false;
      for (;;) {
        const e = usable(o.maxMs);
        const r = e && reached.get(e.name);
        if (r) {
          warn(o.say);
          return r;
        }
        if (!e && !making) {
          refuse();
          begin(make());
        }
        const now = making;
        // (one that was up is only being reached again, by a new daemon, which takes a moment)
        if (!told && (now || e!.state !== "up"))
          o.say(now ? await now.line : "starting a machine, which takes about a minute");
        told = true;
        if (now) await now.done;
        else await bringing.get(e!.name)?.catch(() => {}); // (if it comes to nothing, another is made)
      }
    },
    /** One more machine, because all that are up are full: this account's, or the person's own. The one that is on its way, if there is one.
     * NotNowError if there can't be one, whatever stands in the way. */
    async more(o: { maxMs: number; say(line: string): void }): Promise<Reached> {
      try {
        const before = new Set(reached.keys());
        const coming = entries().find((e) => e.state === "starting" && !making);
        if (coming) {
          o.say("starting a machine, which takes about a minute");
          await bring(coming.name);
        } else {
          if (!making) {
            // (all that are in the record, also one that may not exist: each could cost money)
            const { maxMachines } = moreOf(a);
            if (entries().length >= maxMachines)
              throw new NotNowError(
                `"${a.name}" may have ${maxMachines} at a time (max_machines in heatpipe's config.toml).`,
              );
            refuse();
            begin(make(entries().length > 0));
          }
          const mine = making!;
          o.say(await mine.line);
          await mine.done;
        }
        const all = entries().filter((e) => reached.has(e.name) && isUsable(e.name, o.maxMs));
        const got = all.findLast((e) => !before.has(e.name)) ?? all.at(-1);
        if (!got) throw new Error("The machine disappeared before it was ready.");
        return reached.get(got.name)!;
      } catch (e) {
        throw e instanceof NotNowError ? e : new NotNowError((e as Error).message);
      }
    },
    /** How long a command would wait: one that is up, one that comes from an image or doesn't answer at this moment, or minutes.
     * Or none is made, and need() says why. */
    expect(maxMs: number): "up" | "soon" | "long" | "refused" {
      const e = usable(maxMs);
      const r = e && reached.get(e.name);
      if (r) return r.silentFor === 0 ? "up" : "soon";
      if (e) return fromPlain.has(e.name) ? "long" : "soon";
      if (!making) {
        try {
          refuse();
        } catch {
          return "refused";
        }
      }
      const images = d.db.images(a.name);
      return images.some((i) => i.state === "ready" && !i.bad && i.region === a.region) ? "soon" : "long";
    },
    everyReached: (): Reached[] => [...reached.values()].filter((r) => !closing.has(r.name)),
    reachedOne: (name: string): Reached | null => reached.get(name) ?? null,
    isUsable,
    /** Whether the token may be the trouble, and another worth a try. */
    get isInTrouble() {
      return trouble !== null;
    },
    /** From now on by these settings, and with this cloud, which goes by another token. */
    renew(settings: CloudAccount, cloud?: Cloud, isSameToken = false): void {
      Object.assign(a, settings);
      sizes = null;
      if (!cloud) return;
      d.cloud = cloud;
      if (isSameToken) return; // (so what is known of the machines still holds)
      keys = null;
      trouble = null;
      listed.at = Number.NEGATIVE_INFINITY;
      offer = { at: Number.NEGATIVE_INFINITY, sizes: [] };
      for (const m of [lookedAt, triedAt, oddSince]) m.clear();
      for (const e of entries()) if (e.refused) d.db.changeMachine(e.name, { refused: null });
    },
    /** Whether there is anything to look after. */
    isEmpty: () => entries().length === 0 && !making,

    /** Looks after every machine in the record. To be called every second or so. */
    async tick(): Promise<void> {
      if (ticking) return;
      ticking = true;
      try {
        if (now() - tendedAt >= LOOK_AGAIN && d.db.images(a.name).length > 0) {
          tendedAt = now();
          await tendImages(d, a.name).catch(console.error); // (the cloud can't be reached: the next time then)
        }
        takeOver(); // (and what couldn't be reached the last time)
        const all = new Set([...reached.keys(), ...entries().map((e) => e.name)]);
        for (const name of all) await lookAfter(name);
        if (entries().length === 0) trouble = null;
      } finally {
        ticking = false;
      }
    },

    /** The laptop is about to sleep or stop. The network may be gone in a moment, so there is no time to ask first. */
    async leaving(): Promise<void> {
      const free = [...reached.values()].filter(
        (r) => r.use && !r.use.inUse && !r.use.building && !d.isWaitedFor(r.name),
      );
      const why = { why: "the laptop left", trustRecentMatch: true };
      await Promise.all(free.map((r) => removeMachine(r.name, d, why).catch(console.error)));
    },

    /** Because a person said so. */
    async down(o: { name?: string; force: boolean; stray?: boolean }): Promise<Down> {
      // (one that the cloud refused to delete is worth another try when a person says so)
      const all = entries().filter((e) => e.state !== "maybe" || e.refused);
      const e = o.name ? all.find((x) => x.name === o.name) : all.at(-1);
      if (!e) {
        if (!o.name) return { ok: false, message: "There is no machine to delete." };
        const going = entries().find((x) => x.name === o.name);
        if (going?.id) return { ok: true, message: `${going.name} is being deleted` };
        if (going)
          return {
            ok: true,
            message: `${going.name} may or may not exist, because the cloud never confirmed that it was created. If it shows up, heatpipe will delete it.`,
          };
        const m = (await d.cloud.list(d.tag)).find((x) => x.name === o.name);
        const disk = m ? null : (await leftDisks(d, d.tag)).find((x) => x.name === o.name);
        if (disk) {
          if (!o.stray) return { ok: false, stray: true, message: aboutDisk(disk) };
          await removeLeftDisk(disk.name, d, d.tag);
          listed.disks = listed.disks.filter((x) => x.name !== disk.name);
          return { ok: true, message: `the disk of ${disk.name} is deleted` };
        }
        if (!m) return { ok: false, message: `This laptop has no machine named ${o.name}.` };
        if (!o.stray)
          return {
            ok: false,
            stray: true,
            message: `${m.name} has this laptop's tag, but it isn't in heatpipe's record.`,
          };
        const price = (await d.cloud.sizes()).find((s) => s.slug === m.size)?.price ?? 0;
        d.db.reviveMachine({
          ...{ name: m.name, account: a.name, tag: d.tag, id: m.id, address: m.address, hostKey: "" },
          ...{ size: m.size, price, region: m.region, madeAt: m.createdAt, state: "maybe", heard: null },
          ...{ savingAt: null, image: null, matchedAt: null, refused: null },
        });
      }
      const name = e?.name ?? o.name!;
      const { use, busy } = await isBusy(name);
      if (!o.force && busy) return { ok: false, busy: true, machine: name, message: busy };
      closing.add(name);
      sentAway.add(name);
      if (e?.state === "starting") making = null; // (whoever comes from now on wants another)
      const how = await removeMachine(name, d, { why: "asked to", answers: use !== null });
      if (how === "gone") forget(name);
      else if (how !== "asked" && how !== "unsure") for (const s of [closing, sentAway]) s.delete(name);
      const messages = {
        gone: `${name} is deleted`,
        asked: `${name} is being deleted`,
        unsure: `heatpipe asked the cloud to delete ${name}, but got no answer. It will keep trying until the machine is gone.`,
        denied: `The cloud no longer accepts heatpipe's token, so nothing was deleted. ${NEW_TOKEN}`,
        astray: `The cloud says that ${name} doesn't exist, but the machine still answers. Is the token from a different team? ${NEW_TOKEN}`,
        mismatch: `The name or tag of ${name} was changed in the cloud, so heatpipe won't delete it.`,
        refused: `The cloud refused to delete ${name}: ${d.db.machine(name)?.refused}`,
        unreachable: "The cloud can't be reached, so nothing was deleted.",
      };
      return { ok: how === "gone" || how === "asked" || how === "unsure", message: messages[how] };
    },

    /** So that the next machine is made from the cloud's plain system: without the images, and without the machine there is,
     * which would be saved as the next one. */
    async rebuild(): Promise<Down> {
      const all = entries().filter((e) => e.state !== "maybe");
      for (const e of all) {
        const { busy } = await isBusy(e.name);
        if (busy) return { ok: false, busy: true, message: busy };
      }
      for (const e of all) {
        const got = await self.down({ name: e.name, force: true });
        if (!got.ok) return got;
      }
      for (const i of d.db.images(a.name)) {
        const how = await removeImage(i.name, d);
        if (how !== "gone")
          return { ok: false, message: `The image ${i.name} couldn't be deleted (${how}). Try again.` };
      }
      return { ok: true, message: "the next machine will be created from plain Ubuntu, which takes about 3 minutes" };
    },

    /** `live`: for someone who goes on looking. The cloud is asked once a minute then, since it only takes so many questions. */
    async status(o: { live?: boolean } = {}): Promise<AccountStatus> {
      await Promise.all([...reached.values()].map((r) => r.ask()));
      if (!o.live || Math.abs(now() - listed.at) >= MINUTE) {
        let isDenied = false;
        // One that is in the record now may be deleted before the cloud is asked again, and is no stranger then: the list would still have it.
        const known = new Set(d.db.machines().map((e) => e.name));
        const list = await d.cloud.list(d.tag).catch((e) => {
          isDenied = e instanceof CloudRefused && (e.status === 401 || e.status === 403);
          return [];
        });
        const others = await Promise.all(
          list.filter((m) => !known.has(m.name)).map(async (m) => ((await isGone(m)) ? [] : [m.name])),
        );
        const disks = isDenied ? [] : await leftDisks(d, d.tag).catch(() => []);
        listed = { at: now(), others: others.flat(), disks, isDenied };
      }
      return self.known(o);
    },
    /** The same without asking anybody: what the machines and the cloud said last. */
    known(o: { live?: boolean } = {}): AccountStatus {
      const all = entries();
      const known = new Set(d.db.machines().map((e) => e.name)); // (another account may be the same team's)
      const strays = listed.others.filter((n) => !known.has(n));
      const machines = all.map((e) => {
        const r = reached.get(e.name);
        const use = r?.use ?? null;
        const { name, size, madeAt, state, readyAt, cpus, memory } = e;
        let why: string = state;
        if (state === "maybe") why = e.id ? GOING : "may exist, cloud didn't confirm";
        let goesAt: number | null = null;
        if (state === "up" && use) {
          if (sentAway.has(name)) why = GOING;
          else if (use.inUse || d.isWaitedFor(name)) why = "in use";
          else if (use.building) why = "building a base";
          else {
            why = "idle";
            goesAt = now() + Math.max(0, idleNow(name) - use.idleFor - (r?.useAge ?? 0));
          }
        }
        const { load, runs } = use ?? {};
        return {
          ...{ name, size, madeAt, state, why, goesAt },
          ...{ readyAt, cpus, memory, load, runs, extra: isMore(e) },
          silentFor: r?.silentFor || undefined,
        };
      });
      const needsYou = [
        ...(trouble && all.length > 0
          ? [`${all.map((e) => e.name).join(", ")} can't be managed: ${trouble}. ${NEW_TOKEN}`]
          : listed.isDenied
            ? [`The cloud no longer accepts heatpipe's token, so machines can't be created or deleted. ${NEW_TOKEN}`]
            : []),
        ...all.filter((e) => e.refused).map((e) => `${e.name} can't be deleted: ${e.refused}. Delete it at ${page(e)}`),
        ...strays.map((n) => `${n} still costs money, but isn't in the record. To delete it: heatpipe down ${n}`),
        ...listed.disks.map((x) => `${aboutDisk(x)} To delete it: heatpipe down ${x.name}`),
      ];
      const image = d.db.images(a.name).findLast((i) => i.state === "ready");
      return {
        ...{ account: a.name, machines, strays, needsYou },
        ...{ spent: d.db.spent(a.name, now()), limit: a.monthlyLimit, idleMinutes: a.idleMinutes },
        ...{ size: a.size, maxRunHours: a.maxRunHours, sizes: o.live ? smallerSizes() : undefined },
        image: image ? { madeAt: image.madeAt, bytes: image.bytes } : null,
      };
    },
    stop(): void {
      for (const r of reached.values()) r.stop();
    },
  };
  return self;
}
