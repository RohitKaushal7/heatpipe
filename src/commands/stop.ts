import { openDb } from "../laptop/db.ts";
import { stateRoot } from "../laptop/places.ts";
import { askToStop } from "../status/source.ts";
import { say, UsageError } from "./common.ts";

/** Stops one run, as Ctrl-C where it was started would. */
export async function stopRun(args: string[]): Promise<number> {
  const [id, more] = args;
  if (!id || more || id.startsWith("-")) throw new UsageError("heatpipe stop RUN");
  const run = openDb(stateRoot())
    .openRuns()
    .find((r) => r.id === id);
  if (!run)
    throw new Error(`There is no running command named ${id}. heatpipe status lists the ones that are running.`);
  const { asked, text } = askToStop(run);
  if (!asked) throw new Error(text);
  say(`heatpipe: ${text}`);
  return 0;
}
