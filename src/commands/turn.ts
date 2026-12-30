import { askDaemon } from "../laptop/ask.ts";
import { openDb } from "../laptop/db.ts";
import { stateRoot } from "../laptop/places.ts";
import { isOff, isSetUp, turn } from "../laptop/stand-ins.ts";

/** For what would need a machine. */
export class OffError extends Error {}
export async function refuseWhenOff(isCommand = false): Promise<void> {
  if (!(await isOff())) return;
  const instead = isCommand ? "Run the command directly on your laptop, or turn heatpipe on" : "Turn it on";
  throw new OffError(`turned off, so nothing goes to a machine. ${instead} with: heatpipe on`);
}

/** Turns heatpipe on or off for the whole laptop, and says what that means now. What runs on a machine goes on there. */
export async function turnTo(on: boolean): Promise<string> {
  await turn(on);
  if (on)
    return (await isSetUp())
      ? "turned on. Commands on a project's list go to the machine automatically."
      : "turned on. heatpipe run works again.";
  const said = "turned off. Commands run on your laptop until you turn it on again.";
  const up = openDb(stateRoot())
    .machines()
    .filter((m) => m.state !== "maybe").length;
  if (up === 0) return said;
  // (it deletes them, and one that was killed isn't there to do it)
  await askDaemon().then(
    ({ wire }) => wire.close(),
    () => {},
  );
  return `${said} ${up === 1 ? "The machine is" : "The machines are"} deleted as soon as nothing uses ${up === 1 ? "it" : "them"}.`;
}
