import { existsSync } from "node:fs";
import path from "node:path";
import { tilde } from "../commands/common.ts";
import { deleteMachine } from "../commands/down.ts";
import { turnTo } from "../commands/turn.ts";
import { askDaemon } from "../laptop/ask.ts";
import { readWaitingCosts } from "../laptop/config.ts";
import { openDb, type Past, type RunRow } from "../laptop/db.ts";
import type { Down } from "../laptop/keeper.ts";
import type { Status } from "../laptop/messages.ts";
import { readOutput } from "../laptop/output.ts";
import { configDir, shareDir, stateRoot } from "../laptop/places.ts";
import { whereIs } from "../laptop/process.ts";
import { degrees } from "./laptop.ts";
import { gist } from "./past.ts";
import { readSetup, type Setup } from "./setup.ts";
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
  /** What is written down, and what the record has about it. */
  setup(): Promise<Setup>;
  /** Opens a file in a window of its own, and says what came of it. */
  open(file: string): Promise<string>;
  /** Has a run stopped, and says what is being done about it. */
  stop(r: RunRow): string;
  /** Deletes a machine that heatpipe made. Without `force` it doesn't while something needs it. */
  down(name: string, force: boolean): Promise<Down>;
  /** Turns heatpipe on or off, and says what that means. */
  turn(on: boolean): Promise<string>;
  leave(): void;
};

/** Longer than the daemon waits for a machine that doesn't answer. */
const PATIENCE = 20_000;

/** Asks the `heatpipe run` that waits for it, as Ctrl-C there would: so it ends in its own way, with its own exit code. Asked
 * again, that one gives up on it. */
export function askToStop(r: RunRow): { asked: boolean; text: string } {
  const where = whereIs(r.pid, r.pidStart);
  const name = `"${cut(clean(gist(r.command)), 40)}"`;
  const no = (text: string) => ({ asked: false, text });
  if (where === "elsewhere") return no(`${name} was started in a sandbox, so you can only stop it from there.`);
  if (where !== "running") return no(`The terminal that started ${name} no longer exists.`);
  process.kill(r.pid, "SIGTERM");
  return { asked: true, text: `${name} has been asked to stop.` };
}
export const stopCommand = (r: RunRow): string => askToStop(r).text;

/** With whatever the system opens such a file with. */
export async function openFile(file: string): Promise<string> {
  const program = Bun.which(process.platform === "darwin" ? "open" : "xdg-open", { PATH: process.env.PATH });
  const failed = `Couldn't open ${tilde(file)}`;
  if (!program) return failed;
  // (in a session of its own, so that the window outlives this terminal)
  const proc = Bun.spawn([program, file], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  proc.unref();
  // What fails does so at once, and some stay for as long as the window does.
  const code = await Promise.race([proc.exited, Bun.sleep(1500).then(() => 0)]);
  return code === 0 ? `${path.basename(file)} is opened.` : failed;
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
      throw new Error("heatpipe's daemon stopped");
    },
    past: (since) => db.past(since),
    output: (id) => readOutput(id, { stateRoot: stateRoot() }),
    degrees,
    waitingCosts: () => readWaitingCosts(configDir()),
    setup: () => readSetup({ db, configDir: configDir(), stateRoot: stateRoot(), share: shareDir() }),
    open: async (file) => (existsSync(file) ? openFile(file) : `${tilde(file)} no longer exists.`),
    stop: stopCommand,
    down: (name, force) => deleteMachine({ name, force }),
    turn: turnTo,
    leave() {
      left = true;
      hangUp();
    },
  };
}
