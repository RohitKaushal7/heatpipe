import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { run } from "../shared/proc.ts";
import { type Clock, times } from "../shared/times.ts";
import { type Cloud, CloudRefused, CloudUnreachable, type Size } from "./cloud.ts";
import type { Db } from "./db.ts";
import type { MachineEntry } from "./rules.ts";

export type Tools = { cloud: Cloud; db: Db; clock: Clock };
/** What a new machine is told at creation, and the host key it will answer with. */
export type Fresh = { hostKey: string; userData: string };
export type Wanted = {
  account: string;
  tag: string;
  size: Size;
  region: string;
  image: string;
  /** Which kind of image that is. */
  from?: "image" | "plain";
  keys: string[];
  fresh(): Promise<Fresh>;
};

const newName = () => {
  const letters = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => String.fromCharCode(97 + (b % 26)));
  return `heatpipe-${letters.join("")}`;
};

/** Makes a machine that can't get lost: it is in the record before the cloud is asked, and if the cloud's answer goes missing
 * it is found again by its name. */
export async function makeMachine(d: Tools, o: Wanted): Promise<MachineEntry> {
  await d.cloud.list(o.tag); // (without a network this says so now, before there is anything to keep track of)
  const e = await tryOnce(d, o);
  // The answer was lost and the list doesn't show it. The first stays in the record, to be deleted should it turn up.
  return e ?? (await tryOnce(d, o)) ?? raise(d.cloud.title);
}
function raise(cloud: string): never {
  throw new CloudUnreachable(
    `heatpipe asked ${cloud} for a machine twice, but neither was created. Try again in a minute.`,
  );
}

/** Null when the cloud took the question, gave no answer, and shows no such machine. */
async function tryOnce(d: Tools, o: Wanted): Promise<MachineEntry | null> {
  const { hostKey, userData } = await o.fresh();
  const e: MachineEntry = {
    name: newName(),
    account: o.account,
    tag: o.tag,
    id: null,
    address: null,
    hostKey,
    size: o.size.slug,
    price: o.size.price,
    region: o.region,
    madeAt: d.clock.now(),
    state: "starting",
    heard: null,
    savingAt: null,
    image: null,
    matchedAt: null,
    refused: null,
    from: o.from,
    cpus: o.size.cpus,
    memory: o.size.memory * 2 ** 20,
  };
  d.db.addMachine(e);
  try {
    const { region, image, keys } = o;
    const tags = ["heatpipe", o.tag];
    const id = await d.cloud.create({ name: e.name, tags, size: e.size, region, image, keys, userData });
    if (!d.db.machine(e.name)) {
      // The laptop may have slept meanwhile, and the record given it up. It is there now, so it goes back in, to be deleted.
      d.db.reviveMachine({ ...e, id, state: "maybe" });
      throw new Error("Starting the machine took too long, so heatpipe deletes it. Try again.");
    }
    d.db.changeMachine(e.name, { id });
    return { ...e, id };
  } catch (error) {
    if (error instanceof CloudRefused) {
      d.db.dropMachine(e.name, error.message, d.clock.now());
      throw error;
    }
    if (!(error instanceof CloudUnreachable)) throw error;
    const id = await findByName(d, e).catch((late) => {
      d.db.changeMachine(e.name, { state: "maybe" });
      throw late;
    });
    d.db.changeMachine(e.name, id ? { id } : { state: "maybe" });
    return id ? { ...e, id } : null;
  }
}

/** Looks for 2 minutes. Throws if the cloud can't be reached at the end of it: then nothing is known. */
async function findByName(d: Tools, e: MachineEntry): Promise<string | null> {
  for (const until = d.clock.now() + times().unanswered; ; await d.clock.sleep(5000)) {
    const last = d.clock.now() >= until;
    try {
      const found = (await d.cloud.list(e.tag)).find((m) => m.name === e.name);
      if (found) return found.id;
      if (last) return null;
    } catch (error) {
      if (last) throw error;
    }
  }
}

/** heatpipe's own SSH key, made on first use. The user's keys stay out of it. */
export async function ownKey(stateRoot: string): Promise<{ file: string; public: string }> {
  const dir = path.join(stateRoot, "ssh");
  const file = path.join(dir, "id_ed25519");
  if (!(await Bun.file(`${file}.pub`).exists())) {
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    const made = await mkdtemp(path.join(stateRoot, ".ssh-"));
    await run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "heatpipe", "-f", path.join(made, "id_ed25519")]);
    // Both halves at once; if another process was first, its key is the one.
    await rename(made, dir).catch(() => rm(made, { recursive: true, force: true }));
  }
  return { file, public: (await Bun.file(`${file}.pub`).text()).trim() };
}
