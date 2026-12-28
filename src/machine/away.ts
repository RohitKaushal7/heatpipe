import { times } from "../shared/times.ts";

/** What a machine does by itself when it no longer hears the laptop. While it does, the laptop decides everything. */
export function whatNow(
  /** `held`: a result nobody has fetched, or a folder kept for a look. */
  use: { running: boolean; held: boolean; idleFor: number },
  laptop: { silentFor: number; idle: number; lost: number; watcher: boolean },
): "stay" | "stop runs" | "off" {
  if (laptop.silentFor < times().silent) return "stay";
  if (!use.running && !use.held) return use.idleFor >= laptop.idle ? "off" : "stay";
  if (laptop.silentFor < laptop.lost) return "stay";
  if (laptop.watcher) return "off";
  // A machine that is switched off is billed all the same until something deletes it, and nothing will. So it may as well keep
  // the result until the laptop is back.
  return use.running ? "stop runs" : "stay";
}
