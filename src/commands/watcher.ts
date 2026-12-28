import { type CloudAccount, isCloud, readAccounts } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { digitalOcean } from "../laptop/digitalocean.ts";
import { configDir, laptopId, stateRoot } from "../laptop/places.ts";
import { type Asker, openAsker } from "../laptop/prompt.ts";
import { deleteToken, readToken } from "../laptop/token.ts";
import { cloudflareAccounts, type Target, watcherOff, watcherOn, wranglerHere } from "../laptop/watcher.ts";
import { raise, say, UsageError } from "./common.ts";

const line = (what: string) => say(`   ${what}`);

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
  const asker = openAsker();
  if (!asker) throw new Error("Only a person can do this, in a terminal: it is about a token and your own Cloudflare.");
  process.on("SIGINT", () => process.exit(130));
  if (what === "on") await setUpWatcher(account, asker);
  else {
    const target = await targetFor(account.name, asker);
    if (!target) return 1;
    await watcherOff(target);
    say(
      `heatpipe: the watcher of "${account.name}" is gone. Its token still works until you delete it in the cloud's pages.`,
    );
  }
  asker.close();
  return 0;
}

/** Which Cloudflare account it is about. It asks for a login if there is none. Null if the person doesn't want that. */
async function targetFor(account: string, asker: Asker): Promise<Target | null> {
  const program = wranglerHere();
  let there = await cloudflareAccounts(program);
  if (!there) {
    if (!(await asker.yes("   You aren't logged in to Cloudflare. Log in now, in your browser?"))) return null;
    await Bun.spawn([...program, "login"], { stdio: ["ignore", "inherit", "inherit"] }).exited;
    there = await cloudflareAccounts(program);
  }
  if (!there || there.length === 0)
    throw new Error("Cloudflare says that nobody is logged in. Run wrangler login first.");
  let chosen = there[0]!;
  if (there.length === 1) {
    if (!(await asker.yes(`   In the Cloudflare account "${chosen.name}"?`))) return null;
  } else {
    for (const [i, a] of there.entries()) line(`${i + 1}  ${a.name}`);
    for (;;) {
      const n = Number(await asker.ask("   In which of these Cloudflare accounts?"));
      if (there[n - 1]) {
        chosen = there[n - 1]!;
        break;
      }
    }
  }
  const [tag, db] = [`heatpipe-${await laptopId()}`, openDb(stateRoot())];
  return { account, tag, program, cloudflare: chosen.id, db };
}

/** Asks for a token of its own and puts the watcher in place. False if the person would rather not. */
export async function setUpWatcher(account: CloudAccount, asker: Asker): Promise<boolean> {
  const target = await targetFor(account.name, asker);
  if (!target) return false;
  if (target.db.watcher(account.name)?.ok) {
    await watcherOn({ ...target, token: null, say: line });
    line("✓ the watcher is up to date. It looks every 30 minutes, with the token it has");
    return true;
  }
  // One that was put in the keychain beforehand.
  const before = `${account.name}-watcher`;
  const had = await readToken(before);
  if (!had) {
    line("It needs a token of its own, which can't make or change anything:");
    line("https://cloud.digitalocean.com/account/api/tokens/new, with the custom scopes");
    line("   droplet  read, delete      actions, regions, sizes, vpc, image, snapshot, tag  read");
  }
  for (let tries = 1; ; tries++) {
    const token =
      (tries === 1 && had) || (await asker.ask("   Token for the watcher (it isn't shown):", { hidden: true }));
    const wrong = await whatIsWrong(token, account.name, target.tag);
    if (wrong) {
      line(wrong);
      if (tries === 3) throw new Error("No watcher was set up. heatpipe watcher on tries again.");
      continue;
    }
    line("putting it in place…");
    await watcherOn({ ...target, token, say: line });
    await deleteToken(before); // (from now on it is there and not here)
    line("✓ the watcher looks every 30 minutes, and the token is only there, not on this laptop");
    return true;
  }
}
async function whatIsWrong(token: string, account: string, tag: string): Promise<string | null> {
  if (!/^\S{10,}$/.test(token)) return "That can't be a token.";
  const lacks = await digitalOcean(token)
    .missing()
    .catch((e) => e as Error);
  if (lacks instanceof Error) return lacks.message;
  const needed = lacks.filter((l) => ["droplet:delete", "droplet:read", "tag:read"].includes(l));
  if (needed.length > 0) return `This token lacks: ${needed.join(", ")}`;
  if (!lacks.includes("droplet:create"))
    return "This token can also make machines. The watcher doesn't need that, so make one that can only read and delete them.";
  // A token belongs to one team, and one of another would find nothing to do, for ever. Our tag is only in the right one.
  const own = digitalOcean((await readToken(account)) ?? raise(`There is no cloud token for "${account}".`));
  await own.addTag(tag);
  if (!(await digitalOcean(token).hasTag(tag))) return `This token is of another team than the one of "${account}".`;
  return null;
}
