import { existsSync } from "node:fs";
import path from "node:path";
import {
  type Account,
  type AllowedOne,
  type Listed,
  listProjects,
  readAccounts,
  readAllowed,
  readSettings,
} from "../laptop/config.ts";
import type { Db } from "../laptop/db.ts";
import { checkOf } from "../laptop/service.ts";
import { isOff, isSetUp } from "../laptop/stand-ins.ts";
import { isElsewhere } from "../laptop/version.ts";

// What is written down, for Config: the accounts, the projects and what is set for the laptop, with what the record has about them. A
// token's or a variable's value isn't in here, and has no place on a screen.

export type Setup = {
  /** Where config.toml is, or null if there is none yet. */
  file: string | null;
  /** In the order they are tried. Null: they can't be read, and `mistake` says why. */
  accounts: Account[] | null;
  mistake: string | null;
  /** What was allowed one at a time, with `heatpipe allow`. */
  allowed: AllowedOne[];
  projects: Listed[];
  /** The accounts whose token is in a file, and where, as there is no keychain. */
  tokens: Record<string, string>;
  /** Each account's saved image, with the projects whose base is in it, by their keys. */
  images: Record<string, { madeAt: number; bases: string[] }>;
  /** Off: heatpipe is, and not only that. Null: it was never switched on. */
  routing: "on" | "off" | null;
  /** Whether the end of what a run prints is kept. */
  keepsOutput: boolean;
  /** The check beside the daemon, and when it last ran. */
  check: { at: number | null } | null;
  /** heatpipe's state folder. */
  record: string;
};

export async function readSetup(o: { db: Db; configDir: string; stateRoot: string; share: string }): Promise<Setup> {
  const { db, configDir, stateRoot, share } = o;
  const file = path.join(configDir, "config.toml");
  const short = (e: unknown) => (e as Error).message.replace(file, "").replace(/^[\s,:]+/, "");
  let mistake: string | null = null;
  const orSay = <T>(work: Promise<T>, otherwise: T) =>
    work.catch((e) => {
      mistake ??= short(e);
      return otherwise;
    });
  const accounts = await orSay<Account[] | null>(readAccounts(configDir), null);
  const [allowed, { keepOutput }, projects, wasOn, isNowOff] = await Promise.all([
    orSay(readAllowed(configDir), []),
    orSay(readSettings(configDir), { keepOutput: true }),
    listProjects(configDir, db.projectPlaces()),
    isSetUp(share),
    isOff(share),
  ]);
  const names = (accounts ?? []).map((a) => a.name);
  const ready = db.images().filter((i) => i.state === "ready");
  const of = <T>(what: (name: string) => T | null | undefined) =>
    Object.fromEntries(names.flatMap((name) => [[name, what(name)] as const]).filter(([, v]) => v)) as Record<
      string,
      T
    >;
  return {
    ...{ file: existsSync(file) ? file : null, accounts, mistake, allowed, projects },
    tokens: of((name) => [path.join(stateRoot, "tokens", name)].find(existsSync)),
    images: of((name) => {
      const newest = ready.findLast((i) => i.account === name);
      return newest && { madeAt: newest.madeAt, bases: Object.keys(newest.holds.bases) };
    }),
    routing: isNowOff ? "off" : wasOn ? "on" : null,
    keepsOutput: keepOutput,
    check: isElsewhere() ? null : checkOf(), // (that one looks after the usual heatpipe)
    record: stateRoot,
  };
}
