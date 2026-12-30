import type { Use } from "../shared/protocol.ts";
import type { RunRow, WatcherRow } from "./db.ts";
import type { AccountStatus, Down } from "./keeper.ts";
import type { Waits } from "./room.ts";
import type { Where } from "./where.ts";

// What a command and the daemon say to each other, on this laptop. The command keeps its connection for as long as it lives: that
// is how the daemon knows that the machine is needed, and that a command that was killed has a run to cancel.

/** Why a machine is there that a delete was sent for, or is about to be. */
export const GOING = "being deleted";

/** The command that asks. */
export type Who = { pid: number; start: string; version: string; speaks?: number };
export type Need = {
  who: Who;
  account: string;
  /** Where to go when that one doesn't answer, one after the other, and how long the command may take there. */
  others?: { account: string; maxMs: number }[];
  project: { key: string; name: string };
  /** The folder it is in, for what the project's base is made of. */
  dir: string;
  /** The same for who looks, and for the record. An older heatpipe doesn't say. */
  where?: Where;
  /** The project has a [base] in its configuration. If the machine lacks it, it is built first. */
  base: boolean;
  /** It builds a base there itself, and sends no run. */
  builds?: boolean;
  /** What it is to run, for who looks. */
  command?: string;
  /** For how many ms it waits until a machine is ready for the project. Without it, for as long as that takes. In the queue for room
   * on one that is up it stays, unless this is 0. */
  patience?: number;
  /** By what heatpipe knows what it needs: as in the record, and how many CPUs it was told to use. */
  key?: string;
  rule?: string | null;
  cpus?: number;
  /** A shell. It never waits for room. */
  shell?: boolean;
  /** When it first asked, as Date.now() counts: its place in the queue, also with the next daemon. */
  since?: number;
  maxMs: number;
};
/** For the record: what tells the command from others, the rule if the project calls it heavy, and why it is on a machine if nobody
 * sent it there. */
export type Route = {
  rule: string | null;
  key: string;
  because: string | null;
  reason: string | null;
  /** How many CPUs it was told to use. */
  cpus?: number;
};
export type ToDaemon =
  | ({ t: "need" } & Need)
  /** The connection to the machine is gone, or the daemon was. */
  | ({ t: "again"; machine: string } & Need)
  /** Said before a run is sent, so that no run is ever unknown here. */
  | { t: "run"; id: string; machine: string; command: string; route?: Route }
  | { t: "ended"; id: string; code: number; cpuMs?: number; ram?: number }
  /** `live`: from someone who goes on looking and asks every second, so what costs something is left as it was. `for`: how would this
   * command fare that isn't there yet? */
  | { t: "status"; live?: boolean; for?: { project: string; key: string; rule: string | null } }
  /** `stray`: also one that isn't in the record; a person has typed its name. */
  | { t: "down"; name?: string; force: boolean; stray?: boolean }
  /** Forget the saved image of this account, or of the only one. */
  | { t: "rebuild"; account?: string };
export type FromDaemon =
  /** First of all. */
  | { t: "hello"; pid: number }
  /** For the person or agent who waits. `step`: one of many, for who wants to know exactly. `queued`: a machine is there, and the
   * command stands in the queue for room on it. */
  | { t: "log"; line: string; step?: boolean; queued?: boolean }
  /** `account`: the one it is of, if there was a choice. */
  | { t: "machine"; name: string; socket: string; account?: string }
  /** `status`: if it was the cloud that refused, its answer's. */
  | { t: "refused"; message: string; status?: number }
  /** None is ready within the patience it had. One is on its way. */
  | { t: "later"; message: string }
  /** The machine isn't there any more, nor what ran on it. */
  | { t: "gone"; message: string }
  | { t: "status"; status: Status }
  | ({ t: "down" } & Down);
/** A command that has no machine yet, or one that isn't ready for its project, or has no room at the moment. */
export type Waiting = {
  command: string;
  project: string;
  account: string;
  machine: string | null;
  /** In ms. */
  for: number;
  why: "machine" | "base";
  /** How many CPUs it was told to use. */
  cpus?: number;
  /** Its machine is up and full, and this is how it stands in the queue. */
  room?: Room;
} & Partial<Where>;
export type Room = Pick<Waits, "nth" | "lacks" | "needs" | "free" | "ms">;
export type Status = {
  accounts: (
    | (AccountStatus & {
        watcher: WatcherRow | null;
        /** A machine there stops itself when the laptop is away, so no watcher is needed. */
        stopsItself?: true;
      })
    | { account: string; error: string }
  )[];
  /** Machines of somebody's own. */
  hands: { name: string; up: boolean; use: Use | null }[];
  /** Bases that couldn't be built. */
  broken: { project: string; error: string }[];
  /** Folders of failed runs that are held for a look, and for how long they have been, in ms. */
  kept: { id: string; command: string; for: number }[];
  running: RunRow[];
  last: RunRow[];
  /** It was asked for as `live`, and this daemon knows what that means. */
  live?: true;
  waiting?: Waiting[];
  /** For the command that was asked about: how it would stand on each machine that is up, by its name. Null: it would go at once. */
  would?: Record<string, Room | null>;
  /** Machines of one's own that are up, and don't have its project's packages. */
  unready?: string[];
};
