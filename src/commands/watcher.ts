import { type CloudAccount, isCloud, readAccounts } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { digitalOcean } from "../laptop/digitalocean.ts";
import { configDir, laptopId, stateRoot } from "../laptop/places.ts";
import { deleteToken, readToken } from "../laptop/token.ts";
import { cloudflareAccounts, type Target, watcherOff, watcherOn, wranglerHere } from "../laptop/watcher.ts";
import { hiddenToken, scopes } from "../setup/account.ts";
import { type Guide, openGuide, words } from "../setup/guide.ts";
import { FAILED, raise, say, UsageError } from "./common.ts";

/** `heatpipe watcher on` and `off`. */
export async function watcherCommand(args: string[]): Promise<number> {
  const [what, name, more] = args;
  if ((what !== "on" && what !== "off") || more) throw new UsageError("heatpipe watcher on|off [ACCOUNT]");
  const accounts = (await readAccounts(configDir())).filter(isCloud);
  const account = name ? accounts.find((a) => a.name === name) : accounts.length === 1 ? accounts[0] : null;
  if (!account)
    throw new Error(
      accounts.length === 0
        ? "There is no cloud account yet. Run heatpipe init in a terminal."
        : `Which account? ${accounts.map((a) => `heatpipe watcher ${what} ${a.name}`).join(", or ")}`,
    );
  if (account.cloud === "oracle") {
    say(`heatpipe: "${account.name}" needs no watcher, because a machine at Oracle Cloud can stop itself.`);
    return 0;
  }
  const guide = openGuide();
  if (!guide)
    throw new Error(
      "Only a person can do this, in a terminal, because it needs a token and your own Cloudflare account.",
    );
  process.on("SIGINT", () => process.exit(130));
  try {
    if (what === "on") return (await setUpWatcher(account, guide)) ? 0 : 1;
    const target = await targetFor(account.name, guide);
    if (!target) return 1;
    await guide.wait(
      "Removing the watcher",
      () => watcherOff(target),
      () => ["Watcher", `of "${account.name}" is removed`],
    );
    guide.note("Its token still works until you delete it on DigitalOcean's website.");
    return 0;
  } catch (e) {
    guide.failed((e as Error).message);
    return FAILED;
  } finally {
    guide.close();
  }
}

/** Which Cloudflare account it is about. It asks for a login if there is none. Null if the person doesn't want that. */
async function targetFor(account: string, guide: Guide): Promise<Target | null> {
  const program = wranglerHere();
  const ask = () => guide.wait("Asking wrangler for your Cloudflare accounts", () => cloudflareAccounts(program));
  let there = await ask();
  if (!there) {
    if (!(await guide.yes({ title: "You aren't logged in to Cloudflare. Log in now, in your browser?" }))) return null;
    await Bun.spawn([...program, "login"], { stdio: ["ignore", "inherit", "inherit"] }).exited;
    there = await ask();
  }
  if (!there || there.length === 0)
    throw new Error("You still aren't logged in to Cloudflare. Run wrangler login first.");
  let chosen = there[0]!;
  if (there.length === 1) {
    if (!(await guide.yes({ title: `Use the Cloudflare account "${chosen.name}"?` }))) return null;
  } else
    chosen = await guide.choose({
      title: "Which Cloudflare account?",
      rows: there.map((a) => ({ value: a, name: a.name })),
    });
  const [tag, db] = [`heatpipe-${await laptopId()}`, openDb(stateRoot())];
  return { account, tag, program, cloudflare: chosen.id, db };
}

const SCOPES: [string, string][] = [
  ["droplet", "read, delete"],
  ["actions, regions, sizes, vpc, image, snapshot, tag", "read"],
];
/** Asks for a token of its own and puts the watcher in place. False if the person would rather not. */
export async function setUpWatcher(account: CloudAccount, guide: Guide): Promise<boolean> {
  const target = await targetFor(account.name, guide);
  if (!target) return false;
  if (target.db.watcher(account.name)?.ok) {
    await guide.wait(
      "Updating the watcher",
      () => watcherOn({ ...target, token: null }),
      () => ["Watcher", "up to date", "it checks every 30 minutes, with the token it already has"],
    );
    return true;
  }
  // One that was put in the keychain beforehand.
  const before = `${account.name}-watcher`;
  const had = await readToken(before);
  let problem: string | null = null;
  for (let tries = 1; ; tries++) {
    const token: string = (tries === 1 && had) || (await askForToken(guide, problem));
    problem = await guide.wait("Checking the token", () => whatIsWrong(token, account.name, target.tag));
    if (problem) continue;
    await guide.wait(
      "Sending the watcher to Cloudflare",
      async () => {
        await watcherOn({ ...target, token });
        await deleteToken(before); // (from now on it is there and not here)
      },
      () => ["Watcher", "on, and checks every 30 minutes", "its token is stored only at Cloudflare"],
    );
    return true;
  }
}
const { ink, soft, good } = words;
const askForToken = (guide: Guide, problem: string | null) =>
  guide.type({
    title: "A token for the watcher",
    about: [
      "It needs its own, which can't create or change anything.",
      "",
      `${good("1")}  ${ink("Open DigitalOcean's page for a new token")}`,
      `${good("2")}  ${ink("Choose Custom Scopes, and select these:")}`,
      ...scopes(SCOPES),
      `${good("3")}  ${ink("Create it, copy it, and paste it here.")} ${soft("It isn't shown.")}`,
    ],
    ...{ ...hiddenToken, problem },
  });
async function whatIsWrong(token: string, account: string, tag: string): Promise<string | null> {
  if (!/^\S{10,}$/.test(token)) return "That doesn't look like a token.";
  const lacks = await digitalOcean(token)
    .missing()
    .catch((e) => e as Error);
  if (lacks instanceof Error) return lacks.message;
  const needed = lacks.filter((l) => ["droplet:delete", "droplet:read", "tag:read"].includes(l));
  if (needed.length > 0) return `This token is missing these permissions: ${needed.join(", ")}`;
  if (!lacks.includes("droplet:create"))
    return "This token can also create machines, which the watcher doesn't need. Create one that can only read and delete them.";
  // A token belongs to one team, and one of another would find nothing to do, for ever. Our tag is only in the right one.
  const own = digitalOcean((await readToken(account)) ?? raise(`There is no cloud token for "${account}".`));
  await own.addTag(tag);
  if (!(await digitalOcean(token).hasTag(tag))) return `This token is for a different team than "${account}".`;
  return null;
}
