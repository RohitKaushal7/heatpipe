import { askDaemon } from "../laptop/ask.ts";
import { openDb, type Past } from "../laptop/db.ts";
import type { Status } from "../laptop/messages.ts";
import { readOutput } from "../laptop/output.ts";
import { stateRoot } from "../laptop/places.ts";
import { degrees } from "./laptop.ts";

/** Where the page has everything from. */
export type Source = {
  /** What the daemon says now. It fails if there is no answer, and may be asked again. */
  status(): Promise<Status>;
  past(since: number): Past;
  /** The end of what a run printed, or null if that wasn't kept. */
  output(id: string): Promise<string[] | null>;
  /** How hot the laptop is, if anybody says. */
  degrees(): number | null;
  leave(): void;
};

/** Longer than the daemon waits for a machine that doesn't answer. */
const PATIENCE = 20_000;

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
    leave() {
      left = true;
      hangUp();
    },
  };
}
