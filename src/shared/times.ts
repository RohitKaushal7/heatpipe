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
  /** A machine the cloud doesn't know is forgotten once its runner hasn't answered for this long either. */
  unknown: 30 * SECOND,
  /** A machine this young takes any run, however long that may take. */
  young: HOUR,
  /** A machine that was closed and then not deleted opens by itself after this. */
  closed: 5 * MINUTE,
  /** A runner is asked in vain for this long before it counts as unreachable. */
  unanswered: 2 * MINUTE,
  /** At most this long from asking for a machine until its runner answers. */
  starting: 15 * MINUTE,
  saving: 15 * MINUTE,
  /** A machine of one's own has this long to answer, if there is another account to go to. */
  reach: 2 * SECOND,
  /** And this long if it was there a moment ago: a network that is away for a few seconds shouldn't start a machine in a cloud. */
  blip: 10 * SECOND,
  /** One that does answer has this long until a command can use it. */
  getIn: 30 * SECOND,
  /** A look at a machine of one's own is given up after this, and a change there after the next. */
  look: 30 * SECOND,
  change: 2 * MINUTE,
  /** With a connection that lasts, it is looked at again after this, when a command comes. */
  lookAgain: 5 * MINUTE,
  /** Setting heatpipe up there is given up after this. A command with another account to go to waits for less. */
  settle: 10 * MINUTE,
  settleWait: 2 * MINUTE,
  /** Building a base is stopped after this. */
  building: 30 * MINUTE,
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
  /** A command that waits for a run has this long to find a daemon that was started again. */
  back: 10 * SECOND,
  /** A watcher is asked this often whether it still works. */
  askWatcher: 24 * HOUR,
  /** Ubuntu's updates run on a machine that had its last ones this long ago. */
  updates: 30 * 24 * HOUR,
  /** On a machine of one's own, a project that nothing has used for this long is removed. */
  unused: 30 * 24 * HOUR,
  /** How often that is looked at. */
  clean: 24 * HOUR,
  /** Without a run for this long, a new base may be built. */
  quiet: MINUTE,
};
export type Times = typeof TIMES;

/** In milliseconds. Tests make them shorter through HEATPIPE_TIMES. */
export function times(): Times {
  const set = process.env.HEATPIPE_TIMES;
  return set ? { ...TIMES, ...JSON.parse(set) } : TIMES;
}

export type Clock = {
  now(): number;
  /** For how long something has been: it stands still while the laptop sleeps, and nobody can set it. */
  steady(): number;
  sleep(ms: number): Promise<void>;
};
export const realClock: Clock = {
  now: () => Date.now(),
  steady: () => performance.now(),
  sleep: (ms) => Bun.sleep(ms),
};
