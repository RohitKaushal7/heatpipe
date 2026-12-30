import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { openCloud } from "../laptop/clouds.ts";
import {
  type CloudAccount,
  isCloud,
  normalizeOrigin,
  type Place,
  placeOf,
  type Resolved,
  readAccounts,
  resolveProject,
} from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { type Detected, detectProject } from "../laptop/detect.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { installService } from "../laptop/service.ts";
import { written } from "../laptop/settings.ts";
import { isSetUp } from "../laptop/stand-ins.ts";
import { readToken } from "../laptop/token.ts";
import { isElsewhere } from "../laptop/version.ts";
import { dollars, newAccount, tokenFor } from "../setup/account.ts";
import { firstRun } from "../setup/first.ts";
import { type Guide, openGuide, words } from "../setup/guide.ts";
import { edit } from "../setup/outside.ts";
import { ownMachine, stillThere } from "../setup/own.ts";
import { accountOf, configFile, nameOf } from "../setup/place.ts";
import { FAILED, say, tilde, UsageError } from "./common.ts";
import { offerHooks, switchOn } from "./route.ts";
import { refuseWhenOff } from "./turn.ts";
import { setUpWatcher } from "./watcher.ts";

const { soft, dim } = words;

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
  const guide = openGuide({
    past: o.tokenFromStdin,
    stopped: "Stopped. Run heatpipe init again to continue from here.",
  });
  if (!guide && o.host)
    throw new Error(
      `heatpipe installs a container on ${o.host} and runs commands in it, so only a person can set that up. Ask them to run heatpipe init --host ${o.host} in a terminal, in this folder.`,
    );
  if (!guide) return prepare(place);
  process.on("SIGINT", () => {
    guide.stopped();
    process.exit(130);
  });
  try {
    return await everything(cwd, place, guide, { ...o, piped });
  } catch (e) {
    guide.failed((e as Error).message);
    return FAILED;
  } finally {
    guide.close();
  }
}

async function everything(
  cwd: string,
  place: Place,
  guide: Guide,
  o: { account: string; host: string; piped: string },
): Promise<number> {
  await refuseWhenOff();
  const account = await accountOf(cwd);
  if (account && o.account && o.account !== account.name && !o.host)
    throw new Error(
      `${nameOf(place)} already uses the account "${account.name}". To use "${o.account}" for it, ${(await readAccounts(configDir())).some((a) => a.name === o.account) ? `run heatpipe allow ${o.account}` : `first take it out of [accounts.${account.name}] in ${configFile()}`}.`,
    );
  guide.begin(nameOf(place));
  if (o.host) await ownMachine(place, guide, o);
  else if (!account) await newAccount(place, guide, o);
  else if (isCloud(account)) await tokenFor(account.name, account.cloud, guide, o.piped);
  else await stillThere(account, guide);
  const p = await project(cwd, place, guide);
  if (isCloud(p.resolved.account)) await offerWatcher(p.resolved.account, guide);
  await offerRouting(p.resolved, guide);
  await install(guide);
  return firstRun(cwd, p.resolved, p.proof, guide);
}

/** Without a terminal: the project's configuration, which an agent can write as well as anybody. An account is for a person. */
async function prepare(place: Place): Promise<number> {
  const { file, isNew, found } = await projectFile(place);
  say(`heatpipe: ${isNew ? "wrote" : "already exists:"} ${file}`);
  if (isNew && found) for (const w of found.why) say(`   ${w}`);
  if (await accountOf(place.root)) {
    say("heatpipe: ready. The first heatpipe run -- <command...> sets up everything it needs.");
    return 0;
  }
  say(
    `heatpipe: no account is set up for ${nameOf(place)}, and only a person can add one, because it needs a token and costs money. Ask them to run heatpipe init in a terminal, in this folder.`,
  );
  return FAILED;
}

const headFor = (what: string) =>
  `# How heatpipe runs this ${what}. Written by heatpipe init. You can edit it: all settings are listed here, with what they do.\n\n`;
type ProjectFile = { file: string; isNew: boolean; found: Detected | null };
/** The project's configuration: the one there is, or one made from what the project looks like. */
async function projectFile(place: Place): Promise<ProjectFile> {
  const own = path.join(place.root, "heatpipe.toml");
  const dir = path.join(configDir(), "projects");
  const found = await detectProject(place.root, { stateRoot: stateRoot(), isCarried: !place.origin });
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
    await writeFile(own, `${headFor("folder")}${found.toml}`, { flag: "wx" });
    return { file: own, isNew: true, found };
  }
  const [, owner, ...rest] = place.origin.split("/");
  const names = [rest.at(-1)!, `${owner}-${rest.at(-1)}`].map((n) => path.join(dir, `${n}.toml`));
  const file = (await Bun.file(names[0]!).exists()) ? names[1]! : names[0]!;
  // (the rest of what goes at the top is in found.toml)
  const others = { folder: undefined, name: undefined, branch: undefined, exclude: undefined, env: undefined };
  const text = `${headFor("project")}${written("project", { repo: place.origin, ...others })}\n${found.toml}`;
  await writeFile(file, text, { flag: "wx" });
  return { file, isNew: true, found };
}
/** What heatpipe makes of the project, and the command to try. The file is theirs to change meanwhile, here or in an editor of their own. */
async function project(cwd: string, place: Place, guide: Guide): Promise<{ resolved: Resolved; proof: string }> {
  const { file, isNew, found } = await projectFile(place);
  const EDIT = "\x05";
  let proof = found?.proof ?? "ls";
  let problem: string | null = null;
  for (;;) {
    const now = await resolveProject(cwd, configDir()).catch((e: Error) => e);
    const said = await guide.type({
      title: `${nameOf(place)}, as heatpipe understands it`,
      about: [
        ...(now instanceof Error ? [] : summary(now, found)),
        row("Settings", `${tilde(file)}${isNew ? ", which heatpipe just wrote" : ""}`),
        "",
        "Which command should run first, to see that everything works?",
      ],
      ...{ label: "$", first: proof, problem: now instanceof Error ? now.message : problem },
      press: [{ key: "e", does: "edit the settings", run: () => EDIT }],
    });
    if (said === EDIT) {
      const isEdited = await edit(file);
      problem = isEdited ? null : `There is no editor in $EDITOR. Open ${tilde(file)} yourself, and press Enter here.`;
      continue;
    }
    proof = said || proof;
    const resolved = await resolveProject(cwd, configDir()).catch(() => null);
    if (!resolved) continue; // (it says why)
    guide.settle(["Project", nameOf(place), tilde(file)]);
    return { resolved, proof };
  }
}
const row = (what: string, text: string) => `${dim(what.padEnd(16))}${soft(text)}`;
function summary({ project: p }: Resolved, found: Detected | null): string[] {
  const heavy = [...(p.route?.commands ?? []), ...(p.route?.renders ?? [])];
  if (!p.base && !found?.kind)
    return [
      "heatpipe doesn't recognise this kind of project, so it won't install anything before running commands.",
      "",
    ];
  return [
    ...(found?.kind ? [row("Looks like", found.why.join(", "))] : []),
    ...(p.base?.install ? [row("Installs with", p.base.install)] : []),
    ...(p.base?.warm ? [row("Warms up with", p.base.warm.replace(/ \|\| true$/, ""))] : []),
    ...(heavy.length > 0 ? [row("Heavy commands", heavy.join(", "))] : []),
  ];
}

/** Asked until somebody has said yes. After that only about shells and agents that don't have the hook. */
async function offerRouting(p: Resolved, guide: Guide): Promise<void> {
  const { route } = p.project;
  const rules = [...(route?.commands ?? []), ...(route?.renders ?? [])];
  if (rules.length === 0) return;
  if (await isSetUp()) return switchOn(p); // (this project's rules are new)
  const isWanted = await guide.yes({
    title: "Send heavy commands to the machine automatically?",
    about: [
      `You and your agents type them as usual, and they run on the machine: ${words.ink(rules.join(", "))}.`,
      "To run one on your laptop, put HEATPIPE=off in front of it.",
    ],
    settled: (yes) => ["Routing", yes ? "on" : "off", yes ? "off again: heatpipe off" : "later: heatpipe on"],
  });
  if (!isWanted) return;
  await switchOn(p);
  await offerHooks(guide);
}

/** Asked once for each account; heatpipe watcher on does it later. */
async function offerWatcher(account: CloudAccount, guide: Guide): Promise<void> {
  if (account.cloud === "oracle")
    return guide.settle(["Safety", "the machine stops itself if your laptop goes to sleep", "after an hour at most"]);
  const db = openDb(stateRoot());
  const answered = `watcher declined ${account.name}`;
  if (db.watcher(account.name) || db.wasSaid(answered)) return;
  const token = (await readToken(account.name))!;
  const sizes = await guide.wait("Asking what a night costs", () =>
    openCloud(account, token)
      .sizes()
      .catch(() => []),
  );
  const price = sizes.find((s) => s.slug === account.size)?.price;
  const isWanted = await guide.yes({
    title: "Add a watcher, for when your laptop goes to sleep?",
    about: [
      `If you close the lid during a run, the machine stays on until you are back${price ? `, which can cost ${dollars(Math.round(price * 14))} per night` : ""}.`,
      "A watcher deletes it within an hour and a half. It is a small program in your own Cloudflare account, and free. It needs a second token, which can delete any droplet of this team.",
    ],
  });
  try {
    if (isWanted && (await setUpWatcher(account, guide))) return;
  } catch (e) {
    guide.note((e as Error).message);
  }
  db.sayOnce(answered);
  guide.settle(["Watcher", "not added", "later: heatpipe watcher on"]);
}

/** The daemon's service and the check's timer, for the program as it is installed. */
async function install(guide: Guide): Promise<void> {
  const program = Bun.which("heatpipe");
  if (isElsewhere() || !program || realpathSync(program) !== realpathSync(process.execPath)) return;
  const wrote = await installService(program);
  if (wrote.length > 0)
    guide.settle(["Service", "installed", "it manages the machine, and looks for forgotten ones every 15 minutes"]);
}
