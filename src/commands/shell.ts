import { needMachine } from "../laptop/ask.ts";
import { openDb } from "../laptop/db.ts";
import { stateRoot } from "../laptop/places.ts";
import { GoneError, runOn } from "../laptop/run.ts";
import { hasTerminal, takeTerminal } from "../laptop/terminal.ts";
import { times } from "../shared/times.ts";
import { raise, write } from "./common.ts";
import { inFolder, losses, parseRun } from "./run.ts";

const SHELL = ["bash"];

export async function shellCommand(args: string[]): Promise<number> {
  const at = args.indexOf("--run");
  const id = at === -1 ? null : (args[at + 1] ?? raise("--run needs the name of a run"));
  if (id !== null && args.length > 2) raise("heatpipe shell --run RUN takes no other options");
  const o = id === null ? parseRun(args, "shell") : null;
  if (o && o.command.length > 0)
    raise("heatpipe shell doesn't take a command. To run one, use: heatpipe run -- <command...>");
  if (!hasTerminal())
    raise("heatpipe shell needs a terminal. To run a single command, use: heatpipe run -- <command...>");
  return id === null ? inFolder({ ...o!, command: SHELL }, true) : lookInto(id);
}

/** A shell in the folder that a failed run left. */
async function lookInto(id: string): Promise<number> {
  const none = `There is no folder for run ${id}. Folders are kept for an hour after a run with --keep has failed.`;
  const row = openDb(stateRoot()).run(id);
  if (!row) throw new Error(none);
  const project = { key: row.project, name: row.project.replace(/-[0-9a-f]{8}$/, "") };
  const link = losses("The shell is still open. Press Ctrl-C to end it.");
  const maxMs = times().maxRun;
  const machine = needMachine({
    ...{ account: "", project, dir: process.cwd(), base: false, maxMs, on: row.machine },
    ...{ command: `heatpipe shell --run ${id}`, say: () => {} },
  });
  const first = await machine.first().catch((e) => {
    throw e instanceof GoneError ? new Error(none) : e;
  });
  const terminal = takeTerminal();
  let started = false;
  const env = { TERM: process.env.TERM ?? "xterm-256color" };
  const what = { into: id, argv: SHELL, env, tty: terminal.size(), maxMs };
  const job = runOn({ ...machine, first: async () => first }, what, {
    out: (_, bytes) => write(process.stdout, bytes),
    log() {},
    file() {},
    stdin: terminal.typed(
      () => started && !link.away,
      () => process.exit(130),
    ),
    started() {
      started = true;
    },
    lost: link.lost,
    back: link.back,
  });
  terminal.onResize(job.resize);
  process.on("SIGTERM", () => process.exit(143));
  try {
    const end = await job.done;
    await machine.ended(job.id, end.code, end);
    return end.code;
  } catch (e) {
    throw e instanceof GoneError ? new Error(none) : e;
  } finally {
    terminal.restore();
    link.stop();
    machine.close();
  }
}
