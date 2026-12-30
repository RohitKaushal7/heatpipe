import type { Use } from "../shared/protocol.ts";
import { type Clock, times } from "../shared/times.ts";
import type { Cloud } from "./cloud.ts";
import type { Db } from "./db.ts";
import { whereIs } from "./process.ts";
import { lookAt, removeMachine } from "./remove.ts";
import { isExtra, type MachineEntry, verdict } from "./rules.ts";

/** A runner that answered. */
export type Asked = {
  use: Use;
  close(): Promise<boolean>;
  reopen(): Promise<void>;
  /** True once the machine says that it has no such run. */
  cancel(run: string): Promise<boolean>;
  off(): Promise<void>;
  stop(): void;
};
type CheckTools = {
  /** Null without a token. `idle` is how long the account lets a machine be unused, and `extraIdle` one that was made because others were
   * full, in ms. `maxRun`: how long a run may take. */
  cloudFor(account: string): Promise<{ cloud: Cloud; idle: number; extraIdle: number; maxRun: number } | null>;
  db: Db;
  clock: Clock;
  /** "let in": the machine itself lets us in, but its runner doesn't answer, as while it is being set up again. */
  reach(e: MachineEntry): Promise<Asked | "let in" | null>;
  /** Whether there is a daemon, be it one that hangs. */
  hasDaemon(): boolean;
};

/** Goes over every machine in the record once and deletes those the daemon should have deleted. It shares the rules and the
 * delete with the daemon and nothing else, so it works when the daemon has crashed, hangs, or never starts. Says what it did. */
export async function check(d: CheckTools): Promise<string[]> {
  const said = await Promise.all(d.db.machines().map((e) => checkOne(e, d).catch((x) => `${e.name}: ${x.message}`)));
  return said.filter((line) => line !== null);
}

const NO_TOKEN = "the cloud no longer accepts heatpipe's token.";
const OTHER_TEAM =
  "the cloud says this machine doesn't exist, but the machine still answers. Is the token from a different team?";

/** Ends the runs whose command on this laptop is gone, as after a restart. Nobody will fetch their results, and the machine would
 * hold on to them. True if there were any. */
async function endLeftRuns(machine: string, asked: Asked, d: CheckTools): Promise<boolean> {
  const left = asked.use.runs.filter(({ id, state }) => {
    const r = d.db.run(id);
    if (!r || state === "kept") return false;
    if (r.endedAt !== null) return Math.abs(d.clock.now() - r.endedAt) > times().minute;
    // A command that lives keeps a daemon alive, and that one knows more about it than can be seen from here.
    const now = whereIs(r.pid, r.pidStart);
    return now === "gone" || (now === "elsewhere" && !d.hasDaemon());
  });
  for (const { id } of left) {
    if (!(await asked.cancel(id))) continue; // (the next check tries again)
    d.db.endRun(id, { code: null, at: d.clock.now() });
    console.error(`${machine}: ended run ${id}, whose command no longer exists`);
  }
  return left.length > 0;
}

async function checkOne(first: MachineEntry, d: CheckTools): Promise<string | null> {
  const { name } = first;
  const account = await d.cloudFor(first.account);
  if (!account) return `${name} can't be managed, because there is no cloud token for "${first.account}"`;
  const tools = { cloud: account.cloud, db: d.db, clock: d.clock };
  const entry = () => d.db.machine(name);

  let cloud = await lookAt(first, tools);
  let asked: Asked | null = null;
  let isThere = false;
  const start = d.clock.steady();
  const hasRunner = first.state === "up" || first.state === "starting";
  try {
    // It gets the time to answer that the daemon gives it too: the laptop may have woken a moment ago.
    const patience = cloud === "absent" ? times().unknown : times().unanswered;
    while (cloud !== "unreachable" && cloud !== "off" && cloud !== "mismatch" && cloud !== "fading" && hasRunner) {
      const e = entry();
      if (!e) return null; // (the daemon is alive after all)
      const got = e.address ? await d.reach(e) : null;
      isThere = got !== null;
      asked = got === "let in" ? null : got;
      if (asked) break;
      if (d.clock.steady() - start >= patience) {
        cloud = await lookAt(e, tools);
        break;
      }
      await d.clock.sleep(times().unanswered / 12);
    }
    const e = entry();
    if (!e || cloud === "unreachable" || cloud === "fading") return null;
    if (cloud === "mismatch") return `${name} is left alone, because its name or tag was changed in the cloud`;
    if (asked && (await endLeftRuns(name, asked, d))) return null; // (it has been in use until now, then)
    const seen = {
      cloud,
      runner: asked && { inUse: asked.use.inUse || asked.use.building, idleFor: asked.use.idleFor },
      letIn: isThere,
      silentFor: asked ? 0 : d.clock.steady() - start,
      imageReady: e.state === "saving" && (await account.cloud.images()).some((i) => i.name === e.image && i.ready),
    };
    const isMore = isExtra(e, d.db.machines(), { now: d.clock.now(), maxRun: account.maxRun });
    const o = { idle: isMore ? account.extraIdle : account.idle, grace: times().grace };
    const odd = cloud === "denied" ? NO_TOKEN : cloud === "absent" && asked ? OTHER_TEAM : null;
    if (odd) {
      // It can't be deleted, but it can go off, and then the watcher deletes it.
      const idle = asked && verdict(e, { ...seen, cloud: "on" }, d.clock.now(), o) === "delete";
      if (idle && (await asked!.close())) await asked!.off();
      return `${name} can't be managed: ${odd} Run heatpipe init for a new token.`;
    }
    const what = verdict(e, seen, d.clock.now(), o);
    if (what === "keep" && cloud === "absent" && isThere)
      return `${name} can't be managed: ${OTHER_TEAM} Run heatpipe init for a new token.`;
    if (what === "forget") d.db.dropMachine(name, "the cloud doesn't know it any more", d.clock.now());
    if (what !== "delete") return null;
    if (asked && !(await asked.close())) return null; // (a run has reached it)
    const how = await removeMachine(name, tools, { why: "check" });
    if (how === "gone" || how === "asked") return `${name} was left behind, so it is being deleted`;
    if (how === "unreachable" || how === "denied") await asked?.reopen(); // (nothing was sent)
    if (how === "refused") return `${name} can't be deleted: ${entry()?.refused}`;
    return null;
  } finally {
    asked?.stop();
  }
}
