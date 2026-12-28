const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const TIMES = {
  /** What a minute in the configuration means. */
  minute: MINUTE,
  /** Without use for this long, a machine goes. Each account can set its own. */
  idle: 10 * MINUTE,
  /** The daemon says "here" this often. */
  here: 10 * SECOND,
  /** Silence after which a machine takes the laptop for gone. */
  silent: 30 * SECOND,
  /** How long runs, results and kept folders outlast a laptop that is gone. */
  lost: HOUR,
  /** A runner is asked in vain for this long before it counts as unreachable. */
  unanswered: 2 * MINUTE,
  /** At most this long from asking for a machine until its runner answers. */
  starting: 15 * MINUTE,
  saving: 15 * MINUTE,
  building: 15 * MINUTE,
  /** How long a machine whose "create" got no answer may still turn up. */
  maybe: HOUR,
  /** A result that nobody has fetched for this long is dropped, laptop or not. */
  forget: 24 * HOUR,
  /** How long a failed run's folder is held with --keep. */
  keep: HOUR,
  /** A shell that is about to be closed says so this long before. */
  shellWarn: MINUTE,
  /** The separate check is this much more patient than the daemon. */
  grace: 2 * MINUTE,
  maxRun: 6 * HOUR,
  /** Every run has to be over by this age, an hour before the watcher deletes a machine whatever it does. */
  oldAge: 23 * HOUR,
  /** A daemon that has nothing to do and no machine ends after this. */
  alone: HOUR,
  /** A daemon that doesn't say anything for this long hangs, and is replaced. */
  answer: 3 * SECOND,
  /** Ubuntu's updates run on a machine that had its last ones this long ago. */
  updates: 30 * 24 * HOUR,
  /** Without a run for this long, a new base may be built. */
  quiet: MINUTE,
};
export type Times = typeof TIMES;

/** In milliseconds. Tests make them shorter through HEATPIPE_TIMES. */
export function times(): Times {
  const set = process.env.HEATPIPE_TIMES;
  return set ? { ...TIMES, ...JSON.parse(set) } : TIMES;
}

export type Clock = { now(): number; sleep(ms: number): Promise<void> };
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => Bun.sleep(ms) };
