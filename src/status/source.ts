import { deleteMachine } from "../commands/down.ts";
import { askDaemon } from "../laptop/ask.ts";
import { readWaitingCosts } from "../laptop/config.ts";
import { openDb, type Past, type RunRow } from "../laptop/db.ts";
import type { Down } from "../laptop/keeper.ts";
import type { Status } from "../laptop/messages.ts";
import { readOutput } from "../laptop/output.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { whereIs } from "../laptop/process.ts";
import { degrees } from "./laptop.ts";
import { gist } from "./past.ts";
import { clean, cut } from "./sheet.ts";

/** Where the page has everything from. */
export type Source = {
  /** What the daemon says now. It fails if there is no answer, and may be asked again. */
  status(): Promise<Status>;
  past(since: number): Past;
  /** The end of what a run printed, or null if that wasn't kept. */
  output(id: string): Promise<string[] | null>;
  /** How hot the laptop is, if anybody says. */
  degrees(): number | null;
  /** What a minute of waiting counts as, in dollars. It fails if config.toml says something odd. */
  waitingCosts(): Promise<number>;
  /** Has a run stopped, and says what is being done about it. */
  stop(r: RunRow): string;
  /** Deletes a machine that heatpipe made. Without `force` it doesn't while something needs it. */
  down(name: string, force: boolean): Promise<Down>;
  leave(): void;
};

/** Longer than the daemon waits for a machine that doesn't answer. */
const PATIENCE = 20_000;

/** Asks the `heatpipe run` that waits for it, as Ctrl-C there would: so it ends in its own way, with its own exit code. Asked
 * again, that one gives up on it. */
export function stopCommand(r: RunRow): string {
  const where = whereIs(r.pid, r.pidStart);
  const name = `"${cut(clean(gist(r.command)), 40)}"`;
  if (where === "elsewhere") return `${name} was started in a sandbox, so it can only be stopped there.`;
  if (where !== "running") return `The command that waited for ${name} isn't there any more.`;
  process.kill(r.pid, "SIGTERM");
  return `${name} is asked to stop.`;
}

export function fromDaemon(): Source {
  const db = openDb(stateRoot());
  let talk: Awaited<ReturnType<typeof askDaemon>> | null = null;
  let left = false;
  const hangUp = () => {
    talk?.wire.close();
    talk = null;
  };
  return {
    async status() {
      talk ??= await askDaemon();
      if (left) hangUp();
      const late = Bun.sleep(PATIENCE).then(() => null);
      if (await talk?.wire.send({ t: "status", live: true }))
        for (;;) {
          const got = await Promise.race([talk?.hear(), late]);
          if (!got) break;
          if (got.t === "status") return got.status;
          if (got.t === "refused") throw new Error(got.message);
        }
      hangUp();
      throw new Error("heatpipe's daemon ended");
    },
    past: (since) => db.past(since),
    output: (id) => readOutput(id, { stateRoot: stateRoot() }),
    degrees,
    waitingCosts: () => readWaitingCosts(configDir()),
    stop: stopCommand,
    down: (name, force) => deleteMachine({ name, force }),
    leave() {
      left = true;
      hangUp();
    },
  };
}
