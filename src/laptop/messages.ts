import type { Use } from "../shared/protocol.ts";

// What a command and the daemon say to each other, on this laptop. The command keeps its connection for as long as it lives: that
// is how the daemon knows that the machine is needed, and that a command that was killed has a run to cancel.

/** The command that asks. */
export type Who = { pid: number; start: string; version: string };
export type Need = {
  who: Who;
  account: string;
  /** Another machine than the account's. */
  host?: string;
  project: { key: string; name: string };
  /** The folder it is in, for what the project's base is made of. */
  dir: string;
  maxMs: number;
};
export type ToDaemon =
  | ({ t: "need" } & Need)
  /** The connection to the machine is gone, or the daemon was. */
  | ({ t: "again"; machine: string } & Need)
  /** Said before a run is sent, so that no run is ever unknown here. */
  | { t: "run"; id: string; machine: string; command: string }
  | { t: "ended"; id: string; code: number }
  | { t: "status" }
  | { t: "down"; account?: string; name?: string; force: boolean };
export type FromDaemon =
  /** First of all. */
  | { t: "hello"; pid: number }
  /** For the person or agent who waits. */
  | { t: "log"; line: string }
  | { t: "machine"; name: string; socket: string }
  | { t: "refused"; message: string }
  /** The machine isn't there any more, nor what ran on it. */
  | { t: "gone"; message: string }
  | { t: "status"; status: Status }
  | { t: "ok"; message: string };
export type Status = { machines: { name: string; up: boolean; use: Use | null }[] };
