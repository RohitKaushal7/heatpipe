import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { needMachine, RefusedError } from "../laptop/ask.ts";
import {
  AwayError,
  BoxError,
  type Host,
  limitsOf,
  lookAtBox,
  lookAtHost,
  makeBox,
  recordOf,
  useBox,
} from "../laptop/box.ts";
import { distance, nearest, offered, suggestSize } from "../laptop/choose.ts";
import { type Cloud, CloudRefused, type Size } from "../laptop/cloud.ts";
import {
  type Account,
  addAccount,
  addOwnAccount,
  type CloudAccount,
  changeSize,
  type HandAccount,
  isCloud,
  isHost,
  NoAccountError,
  normalizeOrigin,
  type Place,
  placeOf,
  type Resolved,
  readAccounts,
  resolveProject,
  withOwnAccount,
} from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { type Detected, detectProject } from "../laptop/detect.ts";
import { digitalOcean } from "../laptop/digitalocean.ts";
import { ownKey } from "../laptop/make.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { type Asker, openAsker } from "../laptop/prompt.ts";
import { installService } from "../laptop/service.ts";
import { setupVersion } from "../laptop/settle.ts";
import { isOff, isSetUp } from "../laptop/stand-ins.ts";
import { readToken, saveToken } from "../laptop/token.ts";
import { isElsewhere } from "../laptop/version.ts";
import { say, tilde, UsageError } from "./common.ts";
import { askOnce } from "./down.ts";
import { offerHooks, switchOn } from "./route.ts";
import { inFolder, parseRun } from "./run.ts";
import { setUpWatcher } from "./watcher.ts";

const SCOPES = [
  "droplet      create, read, update, delete",
  "image        create, read, delete",
  "snapshot     read, delete",
  "tag          create, read",
  "ssh_key      create, read",
  "account, regions, sizes, actions, vpc      read",
];
const TOKENS = "https://cloud.digitalocean.com/account/api/tokens/new";
const GB = 1024 ** 3;
const dollars = (n: number) => `$${n < 1 ? n.toFixed(2) : Number(n.toFixed(2))}`;
const step = (n: number, what: string) => say(`\n${n}  ${what}`);
const done = (what: string) => say(`   ✓ ${what}`);
const line = (what: string) => say(`   ${what}`);

/** Sets everything up, from the cloud account to a first command that ran there. It goes by what is there already, so run again it
 * goes on with the first thing that isn't done. */
export async function initCommand(args: string[]): Promise<number> {
  const o = { account: "", tokenFromStdin: false, host: "" };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--token-stdin") o.tokenFromStdin = true;
    else if (args[i] === "--account" && args[i + 1]) o.account = args[++i]!;
    else if (args[i] === "--host" && args[i + 1]) o.host = args[++i]!;
    else throw new UsageError("heatpipe init [--account NAME] [--host NAME | --token-stdin]");
  }
  const cwd = process.cwd();
  const place = await placeOf(cwd);
  const piped = o.tokenFromStdin ? (await Bun.stdin.text()).trim() : "";
  const asker = openAsker({ past: o.tokenFromStdin });
  if (!asker && o.host)
    throw new Error(
      `heatpipe puts a container on ${o.host} and runs commands there, so only a person can set that up. Ask them to run heatpipe init --host ${o.host} in a terminal, in this folder.`,
    );
  if (!asker) return prepare(place);
  process.on("SIGINT", () => process.exit(130));

  const account = await accountOf(cwd);
  if (o.host) await ownMachine(place, asker, o);
  else if (!account) await newAccount(place, asker, { ...o, piped });
  else if (isCloud(account)) await tokenFor(account.name, asker, piped);
  else await stillThere(account, asker);
  const p = await project(cwd, place, asker);
  if (isCloud(p.resolved.account)) await offerWatcher(p.resolved.account, asker);
  await offerRouting(p.resolved, asker);
  asker.close();
  await install();
  return firstRun(cwd, p.resolved, p.proof);
}

/** The account this folder's work may go to already. */
const accountOf = (cwd: string): Promise<Account | null> =>
  resolveProject(cwd, configDir()).then(
    (p) => p.account,
    (e) => {
      if (e instanceof NoAccountError) return null;
      throw e;
    },
  );
const nameOf = (place: Place) => place.origin?.split("/").slice(1).join("/") ?? tilde(place.root);

/** Without a terminal: the project's configuration, which an agent can write as well as anybody. An account is for a person. */
async function prepare(place: Place): Promise<number> {
  const { file, isNew, found } = await projectFile(place);
  say(`heatpipe: ${isNew ? "wrote" : "there is already"} ${file}`);
  if (isNew && found) for (const w of found.why) line(w);
  if (await accountOf(place.root)) {
    say("heatpipe: ready. The first heatpipe run -- <command...> makes what it needs.");
    return 0;
  }
  say(
    `heatpipe: no account may run ${nameOf(place)} yet, and only a person can add one: it takes a token and costs money. Ask them to run heatpipe init in a terminal, in this folder.`,
  );
  return 125;
}

/** Whose projects may run there, besides this one's. */
async function whose(place: Place, asker: Asker): Promise<{ owners: string[]; folders: string[] }> {
  const owner = place.origin?.split("/")[1];
  if (!owner) return { owners: [], folders: [place.root] };
  const said = await asker.ask("   Whose projects may run there? GitHub owners:", { usual: owner });
  const owners = said
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (!owners.includes(owner)) line(`This project is ${owner}'s, so it won't run there.`);
  return { owners, folders: [] };
}

/** Puts heatpipe on a machine of somebody's own, and writes that down. */
async function ownMachine(place: Place, asker: Asker, o: { account: string; host: string }): Promise<void> {
  step(1, "Your machine");
  const there = await readAccounts(configDir());
  let { host: name } = o;
  let a: HandAccount;
  let host: Host;
  for (let tries = 1; ; tries++) {
    name ||= await asker.ask("   Its name in ~/.ssh/config:");
    a = { name: (o.account || name).replace(/[^\w-]+/g, "-"), host: name, owners: [], folders: [] };
    const same = there.find((x) => (isCloud(x) ? x.name === a.name : x.name === a.name || x.host === name));
    if (same) return goOnWith(same, place, asker);
    try {
      if (!isHost(name)) throw new BoxError(`"${name}" can't be the name of a machine.`);
      host = await lookAtHost(a);
      break;
    } catch (e) {
      if (!(e instanceof BoxError || e instanceof AwayError) || tries === 3) throw e;
      line(e.message);
      name = "";
    }
  }
  const all = { memory: Math.floor(host.memory / GB), cpus: host.cpus };
  line(`${name}: ${host.name}, ${host.cpus} CPUs, ${all.memory} GB, Docker ${host.docker}`);
  const { box } = await lookAtBox(a, null);
  if (box)
    line("heatpipe is on it already, for another laptop. This one shares its container, and the limits are for both:");
  else {
    line("heatpipe puts one container there. It opens no port, and what runs in it can't reach that machine's own");
    line("services, your home network or your tailnet. heatpipe remove takes it away again.");
  }
  const now = box ? { memory: Number((box.memory / GB).toFixed(1)), cpus: box.cpus } : all;
  const memory = await number(asker, "   Memory it may use, in GB:", Math.min(now.memory, all.memory), 1, all.memory);
  const cpus = Math.floor(await number(asker, "   CPUs it may use:", Math.min(now.cpus, all.cpus), 1, all.cpus));
  // (what isn't written stays as it is there)
  a = {
    ...{ ...a, ...(await whose(place, asker)) },
    ...((memory < all.memory || memory !== now.memory) && { memory }),
    ...((cpus < all.cpus || cpus !== now.cpus) && { cpus }),
  };
  await withOwnAccount(configDir(), a); // (what stands in the way of that is known before anything is made)
  const shown = progress();
  try {
    if (!box) await makeBox(a, limitsOf(a, host), (what) => shown.begin(what));
    shown.end();
    // Written down before it is set up: whatever goes wrong from here on, heatpipe init goes on with it and heatpipe remove knows it.
    await addOwnAccount(configDir(), a);
    done(`added [accounts.${a.name}] to ${tilde(path.join(configDir(), "config.toml"))}`);
    shown.begin("setup");
    await setUp(a);
    shown.end();
  } catch (e) {
    shown.end(false);
    throw e;
  }
  const its = await accountOf(place.root);
  if (its?.name !== a.name)
    throw new Error(
      its
        ? `${a.host} is ready, but ${nameOf(place)} goes to "${its.name}" first. To have it run on ${a.host} and nowhere else: heatpipe allow ${a.name}`
        : `${a.host} is ready, but ${nameOf(place)} belongs to none of these owners, so this stops here.`,
    );
}
/** Gets the container ready, and has it in the record from the start. */
async function setUp(a: HandAccount): Promise<void> {
  const [key, db] = [await ownKey(stateRoot()), openDb(stateRoot())];
  const { box } = await lookAtBox(a, key.public);
  if (box?.running) db.setBox(a.name, recordOf(a, box, ""));
  db.setBox(a.name, await useBox(a, key, { giveUp: new AbortController().signal }));
}
/** The machine that was asked for has an account already. */
async function goOnWith(a: Account, place: Place, asker: Asker): Promise<void> {
  if (isCloud(a))
    throw new Error(`There is an account "${a.name}" already, in a cloud. Use another name: --account NAME`);
  await stillThere(a, asker);
  const its = await resolveProject(place.root, configDir()).catch(() => null);
  if (its && [its.account, ...its.others].some((x) => x.name === a.name)) return;
  const owner = place.origin?.split("/")[1];
  throw new Error(
    `"${a.name}" doesn't list ${nameOf(place)}. Add ${owner ? `the owner "${owner}"` : "the folder"} to [accounts.${a.name}] in ${tilde(path.join(configDir(), "config.toml"))}, or have this one project run there and nowhere else: heatpipe allow ${a.name}`,
  );
}
/** A machine of somebody's own that is in the configuration: heatpipe may have been taken off it since, or never got ready. */
async function stillThere(a: HandAccount, asker: Asker): Promise<void> {
  const found = await lookAtBox(a, null).catch((e) => {
    // (another account can take this project meanwhile, and a command says it if none can)
    if (e instanceof AwayError) return null;
    throw e;
  });
  if (!found) return;
  const { box, host } = found;
  if (!box && !(await asker.yes(`   heatpipe isn't on ${a.host} any more. Put it there again?`))) return;
  const shown = progress();
  try {
    if (!box) await makeBox(a, limitsOf(a, host), (what) => shown.begin(what));
    if (!box || box.setup !== setupVersion) shown.begin("setup");
    await setUp(a);
    shown.end();
  } catch (e) {
    shown.end(false);
    throw e;
  }
}

async function newAccount(place: Place, asker: Asker, o: { account: string; piped: string }): Promise<void> {
  const there = await readAccounts(configDir());
  const owner = place.origin?.split("/")[1];
  const name = (o.account || owner || "own").replace(/[^\w-]+/g, "-");
  if (there.some((a) => a.name === name))
    throw new Error(
      `There is an account "${name}" already, and it doesn't list ${nameOf(place)}. Allow this one with heatpipe allow ${name}, or add ${owner ? `the owner "${owner}"` : "the folder"} to it in ${tilde(path.join(configDir(), "config.toml"))}.`,
    );
  if (there.length > 0)
    say(
      `This makes a new account for ${nameOf(place)}. To run it in one you have, stop here (Ctrl-C) and use: ${there.map((a) => `heatpipe allow ${a.name}`).join(", or ")}`,
    );

  if (!o.piped) {
    line("Where should its commands run?");
    line("   1  in a cloud: heatpipe makes a machine when one is needed, and deletes it afterwards");
    line("   2  on a Linux machine of your own that SSH reaches, as a desktop at home");
    if ((await asker.ask("   1 or 2?", { usual: "1" })) === "2") return ownMachine(place, asker, { ...o, host: "" });
  }
  step(1, "Cloud account");
  const cloud = await tokenFor(name, asker, o.piped);
  const both = await whose(place, asker);

  step(2, "Machine");
  const [sizes, regions] = await Promise.all([cloud.sizes(), cloud.regions()]);
  const sells = (region: string) => offered(sizes, region).some((s) => s.cpus === 16);
  const some = regions.some((r) => sells(r.slug))
    ? sells
    : (region: string) => sizes.some((s) => s.regions.includes(region));
  // (another API than the cloud's own, as in tests, has its machines nowhere)
  const measure = async (r: string) => (process.env.HEATPIPE_DO_API ? null : distance(cloud.near(r)));
  const [region] = await nearest(regions, some, measure);
  if (!region) throw new Error(`${cloud.title} offers this account no machine anywhere.`);
  line(`Region   ${region.name}${region.ms === null ? "" : `, ${Math.round(region.ms)} ms away (the closest)`}`);
  const size = await chooseSize(sizes, region.slug, asker);
  const limit = await number(asker, "   Limit    Dollars a month, then no new machine is made:", 50, 1, 1_000_000);
  line(`         ${dollars(limit)} is ${Math.floor(limit / size.price)} hours of it.`);
  const settings = { region: region.slug, size: size.slug, monthlyLimit: limit, idleMinutes: 10, maxRunHours: 6 };
  await addAccount(configDir(), { name, ...both, ...settings });
  done(`added [accounts.${name}] to ${tilde(path.join(configDir(), "config.toml"))}`);
  if (!(await accountOf(place.root)))
    throw new Error(`${nameOf(place)} belongs to none of these owners, so this stops here.`);
}

async function number(asker: Asker, question: string, usual: number, least: number, most: number): Promise<number> {
  for (;;) {
    const n = Number((await asker.ask(question, { usual: `${usual}` })).replace(/^\$/, ""));
    if (n >= least && n <= most) return n;
    line(`That has to be a number from ${least} to ${most}.`);
  }
}
async function chooseSize(sizes: Size[], region: string, asker: Asker): Promise<Size> {
  const best = suggestSize(sizes, region);
  const all = offered(sizes, region);
  if (!all.includes(best)) all.unshift(best);
  line(
    `Size     ${all.map((s) => `${s.cpus} CPUs, ${s.memory / 1024} GB, ${dollars(s.price)} an hour`).join("\n            ")}`,
  );
  for (;;) {
    const cpus = Number(await asker.ask("         How many CPUs?", { usual: `${best.cpus}` }));
    const size = all.find((s) => s.cpus === cpus);
    if (size) return size;
    line(`There are ${all.map((s) => s.cpus).join(", ")}.`);
  }
}

/** The cloud, with a token that works and may do all that is needed. The one there is, or one that is asked for. */
async function tokenFor(name: string, asker: Asker, piped: string): Promise<Cloud> {
  const had = piped ? null : await readToken(name);
  if (had) {
    const cloud = digitalOcean(had);
    const wrong = await whatIsWrong(name, cloud);
    if (!wrong) {
      done(`the token of "${name}" works`);
      return cloud;
    }
    line(wrong);
  }
  if (!piped) {
    line(`Make a token at ${TOKENS}`);
    line('Choose "Custom Scopes" and these:');
    for (const s of SCOPES) line(`   ${s}`);
  }
  for (let tries = 1; ; tries++) {
    const token = piped || (await asker.ask("   Token (it isn't shown):", { hidden: true }));
    const cloud = digitalOcean(token);
    const wrong = /^\S{10,}$/.test(token) ? await whatIsWrong(name, cloud) : "That can't be a token.";
    if (!wrong) {
      const { team } = await cloud.account();
      const where = await saveToken(name, token);
      done(
        `works, for team ${team}. It is in ${where === "keychain" ? "your system keychain" : `${tilde(where)}, which only you can read`}`,
      );
      return cloud;
    }
    line(wrong);
    if (piped || tries === 3)
      throw new Error("No token was saved. Run heatpipe init again when you have one that works.");
  }
}
/** Null if nothing is. */
async function whatIsWrong(account: string, cloud: Cloud): Promise<string | null> {
  try {
    const lacks = await cloud.missing();
    if (lacks.length > 0) return `This token may not do everything that is needed. It lacks: ${lacks.join(", ")}`;
  } catch (e) {
    if (e instanceof CloudRefused) return e.message;
    throw e;
  }
  // What is there has to stay within reach: machines, and the images that nobody would know of any more.
  const db = openDb(stateRoot());
  const [now, before] = [await cloud.account(), db.team(account)];
  if (before && before.id !== now.id)
    return `This token is for team ${now.team}, and "${account}" is in another team, ${before.name}. For another team make an account of its own: heatpipe init --account NAME`;
  for (const m of db.machines(account))
    if (m.id && m.matchedAt && !(await cloud.get(m.id)))
      return `This token is for another team than the one that ${m.name} is in. heatpipe couldn't delete it any more.`;
  db.setTeam(account, { id: now.id, name: now.team });
  return null;
}

type ProjectFile = { file: string; isNew: boolean; found: Detected | null };
/** The project's configuration: the one there is, or one made from what the project looks like. */
async function projectFile(place: Place): Promise<ProjectFile> {
  const own = path.join(place.root, "heatpipe.toml");
  const dir = path.join(configDir(), "projects");
  const found = await detectProject(place.root, { stateRoot: stateRoot() });
  await mkdir(dir, { recursive: true });
  if (place.origin)
    for (const f of new Bun.Glob("*.toml").scanSync({
      cwd: dir,
      absolute: true,
      onlyFiles: false,
      throwErrorOnBrokenSymlink: false,
    })) {
      const text = await Bun.file(f)
        .text()
        .catch(() => ""); // (a link to nowhere)
      const said = Bun.TOML.parse(text) as { repo?: string };
      if (said.repo && normalizeOrigin(said.repo) === place.origin) return { file: f, isNew: false, found };
    }
  if (await Bun.file(own).exists()) return { file: own, isNew: false, found };

  // One without an origin has no name that would tell it from others, so its configuration lies in it.
  if (!place.origin) {
    await writeFile(
      own,
      `# How heatpipe runs this folder. Written by heatpipe init; change it as you like.\n${found.toml}`,
      { flag: "wx" },
    );
    return { file: own, isNew: true, found };
  }
  const [, owner, ...rest] = place.origin.split("/");
  const names = [rest.at(-1)!, `${owner}-${rest.at(-1)}`].map((n) => path.join(dir, `${n}.toml`));
  const file = (await Bun.file(names[0]!).exists()) ? names[1]! : names[0]!;
  const text = `# How heatpipe runs this project. Written by heatpipe init; change it as you like.\nrepo = ${JSON.stringify(place.origin)}\n${found.toml}`;
  await writeFile(file, text, { flag: "wx" });
  return { file, isNew: true, found };
}
async function project(cwd: string, place: Place, asker: Asker): Promise<{ resolved: Resolved; proof: string }> {
  step(3, `This project: ${nameOf(place)}`);
  const { file, isNew, found } = await projectFile(place);
  if (found?.kind) line(found.why.join(", "));
  else if (isNew) line("heatpipe doesn't know this kind of project, so it runs commands without preparing anything.");
  line(`${isNew ? "Wrote" : "There is already"} ${tilde(file)}:`);
  const text = await Bun.file(file).text();
  for (const l of text.trimEnd().split("\n")) line(`  │ ${l}`);
  for (;;) {
    const proof = await asker.ask("   Look it over, and change it there if you like. The first command to run?", {
      usual: found?.proof ?? "ls",
    });
    try {
      return { resolved: await resolveProject(cwd, configDir()), proof };
    } catch (e) {
      line((e as Error).message);
    }
  }
}

/** Asked until somebody has said yes. After that only about shells and agents that don't have the hook. */
async function offerRouting(p: Resolved, asker: Asker): Promise<void> {
  const { route } = p.project;
  const rules = [...(route?.commands ?? []), ...(route?.renders ?? [])];
  if (rules.length === 0) return;
  if ((await isSetUp()) && !(await isOff())) return switchOn(p); // (this project's rules are new)
  line(`heatpipe can have these go to the machine by themselves: ${rules.join(", ")}.`);
  line(
    "Then pnpm test, or whatever it is, is enough, for you and for agents. HEATPIPE=off in front of one runs it here.",
  );
  if (!(await asker.yes("   Do that?"))) {
    line("Not now. heatpipe route on does it later.");
    return;
  }
  await switchOn(p);
  await offerHooks(asker, say);
}

/** Asked once for each account; heatpipe watcher on does it later. */
async function offerWatcher(account: CloudAccount, asker: Asker): Promise<void> {
  const db = openDb(stateRoot());
  const answered = `watcher declined ${account.name}`;
  if (db.watcher(account.name) || db.wasSaid(answered)) return;
  step(4, "If your laptop stays off");
  const hours = (await digitalOcean((await readToken(account.name))!).sizes()).find((s) => s.slug === account.size);
  const night = hours ? `, which can cost ${dollars(Math.round(hours.price * 14))} for a night` : "";
  line(`A lid closed during a run leaves the machine on until you are back${night}.`);
  line(
    "A watcher on your own Cloudflare, which costs nothing, deletes it within an hour and a half. It needs a second token,",
  );
  line("one that can delete any droplet of this team.");
  try {
    if ((await asker.yes("   Add it?")) && (await setUpWatcher(account, asker))) return;
  } catch (e) {
    line((e as Error).message);
  }
  db.sayOnce(answered);
  line("Without one for now. heatpipe watcher on adds it later.");
}

/** The daemon's service and the check's timer, for the program as it is installed. */
async function install(): Promise<void> {
  const program = Bun.which("heatpipe");
  if (isElsewhere() || !program || realpathSync(program) !== realpathSync(process.execPath)) return;
  const wrote = await installService(program);
  if (wrote.length > 0) {
    done("installed heatpipe's service, which looks after the machine while there is one");
    done("installed a timer: every 15 minutes it looks for a machine that was left behind");
  }
}

/** What takes long, one line each, with how long it took. */
function progress() {
  let now: { what: string; since: number } | null = null;
  const clear = () => process.stderr.write("\r\x1b[K");
  return {
    begin(what: string) {
      if (now?.what === what) return;
      this.end();
      now = { what, since: performance.now() };
      process.stderr.write(`   … ${what}`);
    },
    end(ok = true) {
      if (!now) return;
      clear();
      const took = `${((performance.now() - now.since) / 1000).toFixed(0)} s`;
      say(`   ${ok ? "✓" : "✗"} ${now.what.padEnd(12)} ${took.padStart(6)}`);
      now = null;
    },
  };
}

/** A machine, the base, and the first command. It stays until all of it has run; Ctrl-C deletes the machine that this made. */
async function firstRun(cwd: string, p: Resolved, proof: string): Promise<number> {
  const db = openDb(stateRoot());
  let { account } = p;
  const had = isCloud(account) ? db.machines(account.name).length > 0 : true;
  step(5, had ? "First command" : "First machine, about 4 minutes");
  const shown = progress();
  let stopping: Promise<never> | null = null;
  let asking: { close(): void } | null = null;
  const undo = (): Promise<never> => {
    stopping ??= (async () => {
      shown.end(false);
      asking?.close(); // (we don't need it any more, so if it is in use, then by another)
      if (!had) await deleteOurs(account.name);
      say("heatpipe: stopped. Run heatpipe init again to go on from here.");
      process.exit(130);
    })();
    return stopping;
  };
  process.removeAllListeners("SIGINT");
  const onInterrupt = () => void undo();
  process.on("SIGINT", onInterrupt);

  for (;;) {
    shown.begin("machine");
    const machine = needMachine({
      ...{ account: account.name, project: { key: p.key, name: p.project.name }, dir: cwd, maxMs: 0 },
      ...{ base: p.project.base !== null, command: "heatpipe init", say: () => {} },
      step(text) {
        if (/^(installing |setting up )/.test(text)) shown.begin("tools");
        else if (text.startsWith("install: ")) shown.begin("packages");
        else if (text.startsWith("warm-up: ")) shown.begin("warm-up");
      },
    });
    asking = machine;
    try {
      const link = await machine.first();
      if (stopping) await stopping;
      shown.end();
      link.close();
      break;
    } catch (e) {
      if (stopping) await stopping;
      shown.end(false);
      const smaller =
        e instanceof RefusedError && e.status === 422 && isCloud(account) ? await offerSmaller(account, e) : false;
      if (!smaller) throw e;
      ({ account } = await resolveProject(cwd, configDir()));
    } finally {
      machine.close();
    }
  }
  process.off("SIGINT", onInterrupt);
  line(`$ ${proof}`);
  const start = performance.now();
  const code = await inFolder({ ...parseRun(["--"]), command: ["bash", "-c", proof] }, false);
  if (code === 130) await undo();
  const took = ((performance.now() - start) / 1000).toFixed(0);
  say(
    `   ${code === 0 ? "✓" : "✗"} it ran there, on your files, in ${took} s${code === 0 ? "" : `, and ended with exit code ${code}`}`,
  );
  say(
    `\n   ${code === 0 ? "Done. Try:" : "The machine works. What this command still needs goes in the project's configuration. Then:"} heatpipe run -- ${proof}`,
  );
  if (isCloud(account)) line(`The machine goes ${account.idleMinutes} minutes after its last run, and is saved first.`);
  return code;
}

/** A new account can't have every size at first. */
async function offerSmaller(a: CloudAccount, e: Error): Promise<boolean> {
  line(e.message);
  if (/limit/i.test(e.message)) return false; // (of how many machines there may be: a smaller one is one more too)
  const cloud = digitalOcean((await readToken(a.name))!);
  const all = offered(await cloud.sizes(), a.region);
  const now = all.find((s) => s.slug === a.size);
  const next = all.filter((s) => s.cpus < (now?.cpus ?? 0)).at(-1);
  if (!next) return false;
  line(
    "New accounts can't have every size. DigitalOcean's support raises that when asked: https://cloudsupport.digitalocean.com",
  );
  const asker = openAsker();
  const yes = await asker?.yes(`   Go on with ${next.cpus} CPUs, ${dollars(next.price)} an hour?`);
  asker?.close();
  if (!yes) return false;
  if (!(await changeSize(configDir(), a.name, a.size, next.slug)))
    throw new Error(
      `Set size = "${next.slug}" under [accounts.${a.name}] in config.toml, and run heatpipe init again.`,
    );
  return true;
}

/** The machine that was made for this, also if it is only being made at this moment. Unless another command uses it by now. */
async function deleteOurs(account: string): Promise<void> {
  const db = openDb(stateRoot());
  say("heatpipe: deleting the machine");
  let busy = 0;
  for (const end = performance.now() + 10_000; performance.now() < end; await Bun.sleep(200)) {
    const all = db.machines(account).filter((m) => m.state !== "maybe");
    if (all.length === 0) continue; // (perhaps it is being asked for at this moment)
    const got = await Promise.all(all.map((m) => askOnce({ t: "down", name: m.name, force: false })));
    if (!got.some((g) => g.t === "down" && g.busy)) {
      for (const g of got) if (g.t === "down") say(`heatpipe: ${g.message}`);
      return;
    }
    busy ||= performance.now();
    if (performance.now() - busy < 2000) continue; // (what we ran there ourselves takes a moment to be over)
    say("heatpipe: another command uses it by now, so it stays, and goes when nobody needs it");
    return;
  }
}
