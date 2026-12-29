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
import { type Asker, openAsker } from "../laptop/prompt.ts";
import { UnsupportedRepoError } from "../laptop/snapshot.ts";
import { isOff, refresh, turn } from "../laptop/stand-ins.ts";
import { inputOf, setForIt } from "../laptop/variables.ts";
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
  if (!route) return `${p.project.name} has no [route] in its configuration`;
  const isTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const script = await scriptsAt(cwd, p.root);
  const match = matchRule(argv, route, { cwd: path.relative(p.root, cwd), isTerminal, script });
  if (!match) return `none of ${p.project.name}'s rules is about it, or it is one that always stays here`;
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
    if (!(e instanceof NoAccountError)) say(`heatpipe: ${e.message}\nheatpipe: so this runs here`);
    return null;
  });
  if (!plan || typeof plan === "string") return runHere(argv);
  const { p, route, match, named, files, verdict, db } = plan;

  const here = async (because: Because, reason: string): Promise<number> => {
    const isLate = because === "late" || because === "no-machine";
    const day = new Date().toDateString();
    const isNew = () => quietly(() => db.sayOnce(`here ${p.key} ${because} ${reason} ${day}`)) ?? true;
    if (isLate) say(`heatpipe: ${reason}, so this runs here`);
    else if (!["short", "quick", "input"].includes(because) && isNew())
      say(`heatpipe: ${reason}, so this runs here (said once a day)`);
    const at = Date.now();
    const code = await runHere(argv, { low: isLate });
    const command = asTyped(argv);
    const what = { project: p.key, command, rule: match.rule, key: match.key, because, reason };
    quietly(() => db.ranHere({ ...what, at, endedAt: Date.now(), code }));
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
      say("heatpipe: this ran on the machine. HEATPIPE=off in front of it runs it here.");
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
  `it needs ${Math.ceil(e.bytes / 1e6)} MB that the machine lacks, most of it ${e.largest[0]?.path}, and max_send is ${route.maxSend / 1e6} MB`;

/** A test may read a file that git ignores without naming it. Those that weren't there are said once. */
const tellIgnored = (p: Resolved, files: string[]): Promise<void> =>
  nameOnce(`${p.key}.ignored`, files, (some) =>
    say(
      `heatpipe: git ignores ${some}, so commands on the machine don't have that. What they need goes in needs under [route] in ${p.project.file}`,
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
    tell(`here: ${plan}`);
    return 0;
  }
  const { p, match, verdict, db } = plan;
  const ready = await whoIsReady(p, db);
  const may = mayGoTo(p).map((a) => a.name);
  const before = may.slice(0, may.indexOf(ready ?? "")).map((n) => `"${n}"`);
  const not = before.length > 0 ? `. ${before.join(" and ")} would come first, but isn't` : "";
  if (await isOff()) tell("here: routing is switched off (heatpipe route on)");
  else if (process.env.HEATPIPE === "off") tell("here: HEATPIPE=off is set");
  else if (verdict.where === "here") tell(`here: ${verdict.why}`);
  else if (ready !== null)
    tell(may.length > 1 ? `on the machine of "${ready}", which is up${not}` : "on the machine: one is up");
  else if (verdict.patience === 0) tell(`here, while a machine starts: none is up, and ${verdict.why}`);
  else
    tell(
      `on the machine, if one is ready within ${verdict.patience / 1000} s, else here: none is up, and ${verdict.why}`,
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
    say("heatpipe: every command runs here from now on. heatpipe route on switches it on again.");
    return 0;
  }
  const p = await resolveProject(process.cwd(), configDir()).catch(() => null);
  await switchOn(p);
  say("heatpipe: commands that a project calls heavy go to the machine by themselves.");
  const asker = openAsker();
  await offerHooks(asker);
  asker?.close();
  return 0;
}
export async function switchOn(p: Resolved | null): Promise<void> {
  await turn(true);
  await refresh(undefined, { force: true, carried: p ? carriedBy(p) : undefined });
}

/** Has a person add the hook wherever it is missing. An agent is told what to ask for. */
export async function offerHooks(asker: Asker | null, line: (text: string) => void = (t) => say(t)): Promise<void> {
  const missing = (await hookPlaces()).filter((h) => !h.isThere);
  for (const h of missing) {
    line(`   For ${h.what}, this goes in ${tilde(h.file)}:`);
    line(`      ${h.shown}`);
    if (!asker) continue;
    if (!(await asker.yes("   Add it?"))) line("   Not added. heatpipe route on asks again.");
    else
      await h.add().then(
        () => line("   ✓ added"),
        (e: Error) => line(`   ${e.message}`),
      );
  }
  if (missing.length > 0 && !asker) line("   heatpipe route on in a terminal adds them.");
  if (missing.length > 0 && asker)
    line("   Shells and agents that are open already go on as before. New ones have it.");
}
