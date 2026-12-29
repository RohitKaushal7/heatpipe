import {
  AwayError,
  BoxError,
  type Host,
  type Limits,
  limitsOf,
  lookAtBox,
  lookAtHost,
  makeBox,
  recordOf,
  useBox,
} from "../laptop/box.ts";
import {
  type Account,
  addOwnAccount,
  type HandAccount,
  isCloud,
  isHost,
  type Place,
  readAccounts,
  resolveProject,
  withOwnAccount,
} from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { ownKey } from "../laptop/make.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { setupVersion } from "../laptop/settle.ts";
import type { Guide } from "./guide.ts";
import { accountOf, configFile, nameOf, number, ownerOf, whose } from "./place.ts";

const GB = 1024 ** 3;

/** Puts heatpipe on a machine of somebody's own, and writes that down. */
export async function ownMachine(place: Place, guide: Guide, o: { account: string; host: string }): Promise<void> {
  const there = await readAccounts(configDir());
  let { host: name } = o;
  let problem: string | null = null;
  let a: HandAccount;
  let host: Host;
  for (;;) {
    if (!name || problem)
      name = await guide.type({
        title: "Which machine?",
        about: [
          "Its name in ~/.ssh/config. It has to run Linux on x64 with Docker, and let you log in without a password.",
        ],
        ...{ first: name, problem },
        wrong: (typed) => (isHost(typed) ? null : `"${typed}" isn't a valid machine name.`),
      });
    a = { name: (o.account || name).replace(/[^\w-]+/g, "-"), host: name, owners: [], folders: [] };
    const same = there.find((x) => (isCloud(x) ? x.name === a.name : x.name === a.name || x.host === name));
    if (same) return goOnWith(same, place, guide);
    try {
      if (!isHost(name)) throw new BoxError(`"${name}" isn't a valid machine name.`);
      host = await guide.wait(`Looking at ${name}`, () => lookAtHost(a));
      break;
    } catch (e) {
      if (!(e instanceof BoxError || e instanceof AwayError)) throw e;
      problem = e.message;
    }
  }
  const all = { memory: Math.floor(host.memory / GB), cpus: host.cpus };
  guide.settle(["Runs on", name, `${host.name}, ${host.cpus} CPUs, ${all.memory} GB, Docker ${host.docker}`]);
  const { box } = await lookAtBox(a, null);
  const now = box ? { memory: Number((box.memory / GB).toFixed(1)), cpus: box.cpus } : all;
  const memory = await number(guide, {
    title: `How much memory may heatpipe use on ${name}?`,
    about: [
      box
        ? "heatpipe is already installed there for another laptop. This laptop will share its container, and the limits apply to both."
        : "heatpipe installs one container there. It doesn't open any ports, and commands in it can't reach that machine's own services, your home network or your tailnet. To remove it, use heatpipe remove.",
    ],
    ...{ first: Math.min(now.memory, all.memory), least: 1, most: all.memory, beside: () => `GB of ${all.memory}` },
    settled: (n) => ["Memory", `${n} GB`, `of ${all.memory}`],
  });
  const cpus = Math.floor(
    await number(guide, {
      title: `How many of its CPUs?`,
      ...{ first: Math.min(now.cpus, all.cpus), least: 1, most: all.cpus, beside: () => `of ${all.cpus}` },
      settled: (n) => ["CPUs", `${Math.floor(n)}`, `of ${all.cpus}`],
    }),
  );
  // (what isn't written stays as it is there)
  a = {
    ...{ ...a, ...(await whose(place, guide)) },
    ...((memory < all.memory || memory !== now.memory) && { memory }),
    ...((cpus < all.cpus || cpus !== now.cpus) && { cpus }),
  };
  await withOwnAccount(configDir(), a); // (what stands in the way of that is known before anything is made)
  await install(guide, a, host, { box: Boolean(box), first: () => addOwnAccount(configDir(), a) });
  guide.settle(["Saved", configFile()]);
  const its = await accountOf(place.root);
  if (its?.name !== a.name)
    throw new Error(
      its
        ? `${a.host} is ready, but ${nameOf(place)} uses "${its.name}" first. To run it only on ${a.host}: heatpipe allow ${a.name}`
        : `${a.host} is ready, but ${nameOf(place)} doesn't belong to any of these owners, so setup stops here.`,
    );
}

/** The container, unless there is one, and everything in it. `first` comes between the two: whatever goes wrong from there on, heatpipe init
 * goes on with it and heatpipe remove knows it. */
async function install(
  guide: Guide,
  a: HandAccount,
  host: Limits,
  o: { box: boolean; first?: () => Promise<unknown> },
): Promise<void> {
  const shown = guide.working(`Installing heatpipe on ${a.host}`, {
    steps: [...(o.box ? [] : ["container"]), "setup"],
  });
  try {
    if (!o.box) await makeBox(a, limitsOf(a, host), (what) => shown.begin(what));
    await o.first?.();
    shown.begin("setup");
    await setUp(a);
    shown.end(["Installed", `on ${a.host}`, "in a container of its own"]);
  } finally {
    shown.end();
  }
}
/** Gets the container ready, and has it in the record from the start. */
async function setUp(a: HandAccount): Promise<void> {
  const [key, db] = [await ownKey(stateRoot()), openDb(stateRoot())];
  const { box } = await lookAtBox(a, key.public);
  if (box?.running) db.setBox(a.name, recordOf(a, box, ""));
  db.setBox(a.name, await useBox(a, key, { giveUp: new AbortController().signal }));
}

/** The machine that was asked for has an account already. */
async function goOnWith(a: Account, place: Place, guide: Guide): Promise<void> {
  if (isCloud(a))
    throw new Error(`There is already a cloud account named "${a.name}". Use another name: --account NAME`);
  await stillThere(a, guide);
  const its = await resolveProject(place.root, configDir()).catch(() => null);
  if (its && [its.account, ...its.others].some((x) => x.name === a.name)) return;
  const owner = ownerOf(place);
  throw new Error(
    `"${a.name}" doesn't list ${nameOf(place)}. Add ${owner ? `the owner "${owner}"` : "the folder"} to [accounts.${a.name}] in ${configFile()}, or let only this project run there: heatpipe allow ${a.name}`,
  );
}
/** A machine of somebody's own that is in the configuration: heatpipe may have been taken off it since, or never got ready. */
export async function stillThere(a: HandAccount, guide: Guide): Promise<void> {
  const found = await guide
    .wait(`Looking at ${a.host}`, () => lookAtBox(a, null))
    .catch((e) => {
      // (another account can take this project meanwhile, and a command says it if none can)
      if (e instanceof AwayError) return null;
      throw e;
    });
  if (!found) return;
  const { box, host } = found;
  if (!box && !(await guide.yes({ title: `heatpipe is no longer installed on ${a.host}. Install it again?` }))) return;
  if (box?.setup === setupVersion) {
    await guide.wait(
      `Looking at ${a.host}`,
      () => setUp(a),
      () => ["Runs on", a.host],
    );
  } else await install(guide, a, host, { box: Boolean(box) });
}
