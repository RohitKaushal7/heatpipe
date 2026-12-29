import { isCloud, readAccounts } from "../laptop/config.ts";
import { openDb, type Past } from "../laptop/db.ts";
import type { Status } from "../laptop/messages.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { whereIs } from "../laptop/process.ts";
import { type Detail, detail, steady } from "./glance.ts";
import { dayStarts } from "./past.ts";
import { fromDaemon } from "./source.ts";
import { monthStart } from "./views.ts";

export type Followed = {
  /** Null if there is no daemon. */
  status(): Promise<Status | null>;
  past(since: number): Past;
  month(s: Status | null): Promise<Detail["month"]>;
  print(line: string): void;
  now(): number;
  isOver(): boolean;
  sleep(ms: number): Promise<void>;
};
const [BUSY, QUIET, AGAIN] = [1000, 2000, 60_000];

/** Prints everything a program needs to show heatpipe, and again whenever it has changed. */
export async function follow(o: Followed): Promise<void> {
  let before: Detail | null = null;
  let printed = "";
  let past = null as { of: string; at: number; p: Past } | null;
  while (!o.isOver()) {
    const s = await o.status().catch(() => null);
    const now = o.now();
    // What the record says beyond this changes with the machines and the runs there are, and with each minute.
    const machines = s?.accounts.map((a) => ("error" in a ? [] : a.machines.map((m) => [m.name, m.state])));
    const of = JSON.stringify([machines, s?.running.map((r) => r.id)]);
    if (past?.of !== of || now - past.at >= AGAIN)
      past = { of, at: now, p: o.past(Math.min(dayStarts(now, 30)[0]!, monthStart(now))) };
    const next: Detail = steady(detail(s, past.p, await o.month(s), now), before);
    const line = JSON.stringify(next);
    if (line !== printed) o.print(line);
    [before, printed] = [next, line];
    await o.sleep(next.glance.state === "none" ? QUIET : BUSY);
  }
}

/** For `heatpipe status --follow`. It starts no daemon: somebody who only looks shouldn't cause one. */
export async function followHere(): Promise<number> {
  const db = openDb(stateRoot());
  const source = fromDaemon();
  const parent = process.ppid;
  await follow({
    async status() {
      const d = db.daemon();
      return d && whereIs(d.pid, d.start) === "running" ? source.status() : null;
    },
    past: (since) => db.past(since),
    async month(s) {
      if (s)
        return s.accounts.flatMap((a) =>
          "error" in a ? [] : [{ account: a.account, spent: a.spent, limit: a.limit }],
        );
      const all = await readAccounts(configDir()).catch(() => []);
      return all.flatMap((a) =>
        isCloud(a) ? [{ account: a.name, spent: db.spent(a.name, Date.now()), limit: a.monthlyLimit }] : [],
      );
    },
    print: (line) => void process.stdout.write(`${line}\n`),
    now: Date.now,
    // (a line that can't be written ends it too, but there may be none to write for hours)
    isOver: () => process.ppid !== parent,
    sleep: Bun.sleep,
  });
  source.leave();
  return 0;
}
