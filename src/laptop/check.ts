import type { Use } from "../shared/protocol.ts";
import { type Clock, times } from "../shared/times.ts";
import type { Cloud } from "./cloud.ts";
import type { Db } from "./db.ts";
import { lookAt, removeMachine } from "./remove.ts";
import { type MachineEntry, verdict } from "./rules.ts";

/** A runner that answered. */
export type Asked = { use: Use; close(): Promise<boolean>; stop(): void };
type CheckTools = {
  /** Null without a token. `idle` is how long the account lets a machine be unused, in ms. */
  cloudFor(account: string): Promise<{ cloud: Cloud; idle: number } | null>;
  db: Db;
  clock: Clock;
  reach(e: MachineEntry): Promise<Asked | null>;
};

/** Goes over every machine in the record once and deletes those the daemon should have deleted. It shares the rules and the
 * delete with the daemon and nothing else, so it works when the daemon has crashed, hangs, or never starts. Says what it did. */
export async function check(d: CheckTools): Promise<string[]> {
  const said = await Promise.all(d.db.machines().map((e) => checkOne(e, d).catch((x) => `${e.name}: ${x.message}`)));
  return said.filter((line) => line !== null);
}

async function checkOne(first: MachineEntry, d: CheckTools): Promise<string | null> {
  const { name } = first;
  const account = await d.cloudFor(first.account);
  if (!account) return `${name} can't be looked after: there is no cloud token for "${first.account}"`;
  const tools = { cloud: account.cloud, db: d.db, clock: d.clock };
  const entry = () => d.db.machine(name);

  let cloud = await lookAt(first, tools);
  let asked: Asked | null = null;
  const start = d.clock.now();
  const hasRunner = first.state === "up" || first.state === "starting";
  try {
    // It gets the time to answer that the daemon gives it too: the laptop may have woken a moment ago.
    const patience = times().unanswered;
    while (cloud === "on" && hasRunner && !asked) {
      const e = entry();
      if (!e) return null; // (the daemon is alive after all)
      asked = e.address ? await d.reach(e) : null;
      if (asked) break;
      if (d.clock.now() - start >= patience) {
        cloud = await lookAt(e, tools);
        break;
      }
      await d.clock.sleep(patience / 12);
    }
    const e = entry();
    if (!e || cloud === "unreachable") return null;
    if (cloud === "mismatch") return `${name} isn't touched: its name or tag was changed in the cloud`;
    const seen = {
      cloud,
      runner: asked && { inUse: asked.use.inUse || asked.use.building, idleFor: asked.use.idleFor },
      silentFor: asked ? 0 : d.clock.now() - start,
      imageReady: e.state === "saving" && (await account.cloud.images()).some((i) => i.name === e.image && i.ready),
    };
    const what = verdict(e, seen, d.clock.now(), { idle: account.idle, grace: times().grace });
    if (what === "forget") d.db.dropMachine(name, "the cloud doesn't know it any more", d.clock.now());
    if (what !== "delete") return null;
    if (asked && !(await asked.close())) return null; // (a run has reached it)
    const how = await removeMachine(name, tools, { why: "check" });
    if (how === "gone" || how === "asked") return `${name} was left behind, and is deleted`;
    if (how === "refused") return `${name} can't be deleted: ${entry()?.refused}`;
    return null;
  } finally {
    asked?.stop();
  }
}
