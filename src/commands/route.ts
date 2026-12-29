import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { askDaemon, LaterError } from "../laptop/ask.ts";
import {
  type Account,
  isCloud,
  NoAccountError,
  type Resolved,
  type RouteConfig,
  resolveProject,
} from "../laptop/config.ts";
import { type Db, openDb } from "../laptop/db.ts";
import { type Because, decide, type Verdict } from "../laptop/decide.ts";
import { wrongFfmpeg } from "../laptop/ffmpeg.ts";
import { type Match, matchRule, plainForm } from "../laptop/heavy.ts";
import { runHere } from "../laptop/here.ts";
import { places as hookPlaces } from "../laptop/hooks.ts";
import { RunnerError } from "../laptop/link.ts";
import { ignoredBut, type Named, whatItNames } from "../laptop/named.ts";
import { LargePackError } from "../laptop/pack.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { whereIs } from "../laptop/process.ts";
import { UnsupportedRepoError } from "../laptop/snapshot.ts";
import { isOff, refresh, turn } from "../laptop/stand-ins.ts";
import { inputOf, setForIt } from "../laptop/variables.ts";
import { type Guide, openGuide, words } from "../setup/guide.ts";
import { asTyped, say, tilde, UsageError } from "./common.ts";
import { inFolder, nameOnce, parseRun } from "./run.ts";

type Plan = {
  p: Resolved;
  route: RouteConfig;
  match: Match;
  named: Named;
  /** Files it names, which come back if they were changed, whatever they are. */
  files: string[];
  verdict: Verdict;
  db: Db;
};
/** What to do with a command, or why heatpipe has nothing to do with it. */
async function planFor(argv: string[], cwd = process.cwd()): Promise<Plan | string> {
  const p = await resolveProject(cwd, configDir());
  const { route } = p.project;
  if (!route) return `${p.project.name} has no [route] section in its configuration`;
  const isTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const script = await scriptsAt(cwd, p.root);
  const match = matchRule(argv, route, { cwd: path.relative(p.root, cwd), isTerminal, script });
  if (!match)
    return `no rule of ${p.project.name} matches it, or it is a form that always runs locally, such as --watch`;
  const db = openDb(stateRoot());
  const plain = plainForm(argv);
  const isFfmpeg = plain[0] === "ffmpeg";
  const named = await whatItNames(isFfmpeg ? plain : argv, {
    ...{ cwd, root: p.root, accountFolders: [p.account, ...p.others].flatMap((a) => a.folders) },
    ...{ packages: p.project.base?.packages ?? [], isFfmpeg },
    async isOurs(file) {
      const s = await lstat(file).catch(() => null);
      return s !== null && (quietly(() => db.wrote.isOurs(file, s)) ?? false);
    },
  });
  const inside = named.inside.map((f) => path.join(p.root, f));
  const isFile = await Promise.all(
    inside.map((f) =>
      stat(f).then(
        (s) => s.isFile(),
        () => false,
      ),
    ),
  );
  // (what a link or a list leads to comes back as other changes do, and not whatever it is: nobody typed it)
  const files = [...named.outs, ...inside.filter((_, i) => isFile[i] && !named.overLink?.includes(named.inside[i]!))];
  const known = process.env.HEATPIPE_KNOWN;
  const variables = known === undefined ? null : setForIt(process.env, known).filter((n) => !p.project.env.includes(n));
  const verdict = decide(
    {
      ...{ input: inputOf(), variables, named },
      ...{ guess: db.guess(p.key, match), steady: db.steady(p.key, match.key), isRender: match.isRender },
      ffmpeg: match.isRender
        ? await wrongFfmpeg({
            version: p.project.tools?.versions.ffmpeg,
            file: p.project.file,
            program: Bun.which("ffmpeg"),
          })
        : null,
    },
    route,
  );
  return { p, route, match, named, files, verdict, db };
}

/** For heatpipe's own notes, which are none of the command's concern: the disk may be full. */
function quietly<T>(work: () => T): T | null {
  try {
    return work();
  } catch {
    return null;
  }
}
/** What the nearest package calls a script. */
async function scriptsAt(cwd: string, root: string): Promise<(name: string) => string | null> {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const file = Bun.file(path.join(dir, "package.json"));
    if (await file.exists()) {
      const { scripts = {} } = await file.json().catch(() => ({}));
      return (name) => (typeof scripts[name] === "string" ? scripts[name] : null);
    }
    if (dir === root || dir === path.dirname(dir)) return () => null;
  }
}

/** The command goes on the laptop now, whatever the machine does. */
class GivenUpError extends Error {}
/** Beyond its patience, for everything else that has to happen before a run is sent. */
const SLACK = 3000;

/** `heatpipe caught <command...>`: a stand-in has seen a word of a rule in it. Whatever goes wrong before the command is on a
 * machine, it runs here. */
export async function caughtCommand(argv: string[]): Promise<number> {
  const plan = await planFor(argv).catch((e: Error) => {
    if (!(e instanceof NoAccountError)) say(`heatpipe: ${e.message}\nheatpipe: running it on your laptop instead`);
    return null;
  });
  if (!plan || typeof plan === "string") return runHere(argv);
  const { p, route, match, named, files, verdict, db } = plan;

  const here = async (because: Because, reason: string): Promise<number> => {
    const isLate = because === "late" || because === "no-machine";
    const day = new Date().toDateString();
    const isNew = () => quietly(() => db.sayOnce(`here ${p.key} ${because} ${reason} ${day}`)) ?? true;
    if (isLate) say(`heatpipe: ${reason}, so this runs on your laptop`);
    else if (!["short", "quick", "input"].includes(because) && isNew())
      say(`heatpipe: ${reason}, so this runs on your laptop (shown once a day)`);
    const at = Date.now();
    const code = await runHere(argv, { low: isLate });
    const command = asTyped(argv);
    const what = { project: p.key, command, rule: match.rule, key: match.key, because, reason };
    quietly(() => db.ranHere({ ...what, at, endedAt: Date.now(), code }));
    quietly(() => db.ranIn(p.key, p));
    return code;
  };
  if (verdict.where === "here") return here(verdict.because, verdict.why);

  const { patience, why } = verdict;
  let isSent = false;
  let isGiven = false;
  let isGivenUp = false;
  const job = inFolder(
    {
      ...parseRun(["--"]),
      command: argv,
      with: named.folders,
      out: files,
      routed: {
        ...{ rule: match.rule, key: match.key, why, patience },
        ...{ also: [...route.needs, ...named.inside], maxSend: route.maxSend, brings: route.brings },
        many: named.many ?? [],
        check() {
          if (isGivenUp) throw new GivenUpError();
        },
        given() {
          isGiven = true;
        },
        sent(is) {
          isSent = is;
        },
      },
    },
    false,
  );
  const { packages = [], kept = [] } = p.project.base ?? {};
  const ignored = ignoredBut(p.root, { packages, kept, needs: route.needs, brings: route.brings }).catch(() => []);
  const tooLong = async () => {
    await Bun.sleep(patience + SLACK);
    // Once there is a machine, it takes what it takes: the first look at a large repo is a slow one.
    while (isGiven || isSent) await Bun.sleep(1000);
    isGivenUp = true;
    throw new LaterError("no machine was ready in time");
  };
  try {
    const code = await Promise.race([job, tooLong()]);
    await tellIgnored(p, await ignored);
    if (code !== 0 && code !== 130 && code !== 143)
      say("heatpipe: this ran on the machine. To run it on your laptop, put HEATPIPE=off in front of it.");
    return code;
  } catch (e) {
    // With `ran`, or without a word from the machine, the command may have done something there already.
    if (e instanceof RunnerError ? e.ran : isSent) throw e;
    isGivenUp = true;
    job.catch(() => {});
    if (e instanceof LaterError)
      return patience === 0
        ? here("short", `no machine was ready, and ${why}`)
        : here("late", "no machine was ready in time");
    if (e instanceof LargePackError) return here("file", tooLarge(e, route));
    const first = (e as Error).message.split("\n")[0]!.replace(/[.:]$/, "");
    return here(e instanceof UnsupportedRepoError ? "file" : "no-machine", first);
  }
}
const tooLarge = (e: LargePackError, route: RouteConfig) =>
  `it needs ${Math.ceil(e.bytes / 1e6)} MB that the machine doesn't have, mostly ${e.largest[0]?.path}, and max_send is ${route.maxSend / 1e6} MB`;

/** A test may read a file that git ignores without naming it. Those that weren't there are said once. */
const tellIgnored = (p: Resolved, files: string[]): Promise<void> =>
  nameOnce(`${p.key}.ignored`, files, (some) =>
    say(
      `heatpipe: git ignores ${some}, so the machine doesn't have it. If a command needs it, list it under needs in the [route] section of ${p.project.file}`,
    ),
  );

/** Where its commands can end up. What comes after a cloud never gets one: a cloud makes a machine if there is none. */
function mayGoTo(p: Resolved): Account[] {
  const all = [p.account, ...p.others];
  const cloud = all.findIndex(isCloud);
  return cloud === -1 ? all : all.slice(0, cloud + 1);
}
/** The account that has a machine up for this project. Nothing is started to find out. */
async function whoIsReady(p: Resolved, db: Db): Promise<string | null> {
  const d = db.daemon();
  if (!d || whereIs(d.pid, d.start) !== "running") return null;
  const may = mayGoTo(p);
  let hands: string[] = [];
  if (may.some((a) => !isCloud(a))) {
    const { wire, hear } = await askDaemon();
    await wire.send({ t: "status" });
    const got = await hear();
    wire.close();
    if (got?.t === "status") hands = got.status.hands.filter((h) => h.up).map((h) => h.name);
  }
  const isUp = (a: Account) =>
    isCloud(a) ? db.machines(a.name).some((m) => m.state === "up") : hands.includes(`host:${a.name}:${a.host}`);
  return may.find(isUp)?.name ?? null;
}

/** The repo's own configuration, if that is the one that counts. */
const carriedBy = (p: Resolved) => (p.project.file === path.join(p.root, "heatpipe.toml") ? p.project.file : undefined);

/** `heatpipe why -- <command...>`. */
export async function whyCommand(args: string[]): Promise<number> {
  const argv = args[0] === "--" ? args.slice(1) : args;
  if (argv.length === 0) throw new UsageError("heatpipe why -- <command...>");
  const plan = await planFor(argv);
  if (typeof plan !== "string") await refresh(undefined, { carried: carriedBy(plan.p) });
  const tell = (line: string) => void process.stdout.write(`${line}\n`);
  if (typeof plan === "string") {
    tell(`on your laptop: ${plan}`);
    return 0;
  }
  const { p, match, verdict, db } = plan;
  const ready = await whoIsReady(p, db);
  const may = mayGoTo(p).map((a) => a.name);
  const before = may.slice(0, may.indexOf(ready ?? "")).map((n) => `"${n}"`);
  const not = before.length > 0 ? `. ${before.join(" and ")} would be tried first, but isn't up` : "";
  if (await isOff()) tell("on your laptop: routing is off. Turn it on with heatpipe route on");
  else if (process.env.HEATPIPE === "off") tell("on your laptop: HEATPIPE=off is set");
  else if (verdict.where === "here") tell(`on your laptop: ${verdict.why}`);
  else if (ready !== null)
    tell(may.length > 1 ? `on the machine of "${ready}", which is up${not}` : "on the machine: one is up");
  else if (verdict.patience === 0) tell(`on your laptop, while a machine starts: none is up, and ${verdict.why}`);
  else
    tell(
      `on the machine, if one is ready within ${verdict.patience / 1000} s, otherwise on your laptop: none is up, and ${verdict.why}`,
    );
  tell(`rule: ${match.rule}, in ${p.project.file}`);
  return 0;
}

/** `heatpipe route on` and `off`. */
export async function routeCommand(args: string[]): Promise<number> {
  const [what, more] = args;
  if ((what !== "on" && what !== "off") || more) throw new UsageError("heatpipe route on|off");
  if (what === "off") {
    await turn(false);
    say("heatpipe: routing is off. Every command runs on your laptop until you run heatpipe route on.");
    return 0;
  }
  const p = await resolveProject(process.cwd(), configDir()).catch(() => null);
  await switchOn(p);
  say("heatpipe: routing is on. Commands on a project's list go to the machine automatically.");
  const guide = openGuide({ stopped: "Stopped. Run heatpipe route on again to be asked again." });
  await offerHooks(guide);
  guide?.close();
  return 0;
}
export async function switchOn(p: Resolved | null): Promise<void> {
  await turn(true);
  await refresh(undefined, { force: true, carried: p ? carriedBy(p) : undefined });
}

/** Has a person add the hook wherever it is missing. An agent is told what to ask for. */
export async function offerHooks(guide: Guide | null): Promise<void> {
  const missing = (await hookPlaces()).filter((h) => !h.isThere);
  if (missing.length === 0) return;
  if (!guide) {
    for (const h of missing) {
      say(`   For ${h.what}, heatpipe adds this to ${tilde(h.file)}:`);
      say(`      ${h.shown}`);
    }
    say("   To add them, run heatpipe route on in a terminal.");
    return;
  }
  let isAdded = false;
  for (const h of missing) {
    const isWanted = await guide.yes({
      title: `Turn it on for ${h.what}?`,
      about: [`heatpipe adds this to ${tilde(h.file)}:`, "", `  ${words.ink(h.shown)}`],
    });
    const problem = isWanted ? await h.add().catch((e: Error) => e.message) : null;
    if (problem) guide.note(problem);
    else
      guide.settle([
        "Hook",
        `${isWanted ? "added" : "not added"} for ${h.what}`,
        isWanted ? tilde(h.file) : "later: heatpipe route on",
      ]);
    isAdded ||= isWanted && !problem;
  }
  if (isAdded) guide.note("Shells and agents that are already open don't change. New ones will use it.");
}
