import path from "node:path";
import { TITLES } from "../laptop/cloud.ts";
import { openCloud } from "../laptop/clouds.ts";
import {
  addAllowed,
  allowedFile,
  type CloudAccount,
  isCloud,
  NoAccountError,
  placeOf,
  readAccounts,
  resolveProject,
} from "../laptop/config.ts";
import { configDir } from "../laptop/places.ts";
import { readToken } from "../laptop/token.ts";
import { openGuide, words } from "../setup/guide.ts";
import { say, tilde, UsageError } from "./common.ts";

/** Lets one repo that belongs to no account run in one. Only a person can: what runs there can be read by others. */
export async function allowCommand(args: string[]): Promise<number> {
  const [name, more] = args;
  if (more || name?.startsWith("-")) throw new UsageError("heatpipe allow [ACCOUNT]");
  const cwd = process.cwd();
  const accounts = await readAccounts(configDir());
  if (accounts.length === 0) throw new Error("There is no account yet. Run heatpipe init in a terminal.");
  const its = await resolveProject(cwd, configDir()).catch((e) => {
    if (e instanceof NoAccountError) return null;
    throw e;
  });
  const place = await placeOf(cwd);
  const what = place.origin?.split("/").slice(1).join("/") ?? path.basename(place.root);
  // One that is named is a choice, unless it is the only one anyway: from then on it goes there and nowhere else.
  const may = its ? [its.account, ...its.others].map((a) => a.name) : [];
  if (its && (!name || (may.length === 1 && may[0] === name))) {
    say(`heatpipe: ${what} already runs in the account "${name ?? its.account.name}"`);
    return 0;
  }
  const account = name ? accounts.find((a) => a.name === name) : accounts.length === 1 ? accounts[0] : null;
  if (!account)
    throw new Error(
      `${name ? `There is no account "${name}"` : "Choose an account"}: ${accounts.map((a) => `heatpipe allow ${a.name}`).join(", or ")}`,
    );
  const guide = openGuide();
  if (!guide)
    throw new Error(
      `Only a person can allow ${what} to run in "${account.name}", because other people may be able to read what runs there. Ask them to run heatpipe allow${name ? ` ${name}` : ""} in a terminal, in this folder.`,
    );
  const who = isCloud(account)
    ? `Everyone with access to ${await cloudOf(account)}`
    : `Everyone who can log in to ${account.host}`;
  await guide.type({
    title: `Run ${what} on the machine of the account "${account.name}"${its ? " and nowhere else" : ""}?`,
    about: [
      `${who} will be able to read its files, including uncommitted changes, and its output.`,
      "",
      `Type ${words.ink(what)} to allow it.`,
    ],
    wrong: (typed) => (typed === what ? null : `That isn't ${what}.`),
    enter: "allow it",
  });
  guide.close();
  const one = place.origin ? { repo: place.origin } : { folder: place.root };
  await addAllowed(configDir(), { ...one, account: account.name });
  guide.settle(["Allowed", what, `to undo this, remove its line from ${tilde(allowedFile(configDir()))}`]);
  return 0;
}

/** What to call the account at the cloud: its team, if that can be asked. */
async function cloudOf(account: CloudAccount): Promise<string> {
  const token = await readToken(account.name);
  if (!token) return `that ${TITLES[account.cloud]} account`;
  const team = await openCloud(account, token)
    .account()
    .catch(() => null);
  return team?.team ? `the ${TITLES[account.cloud]} team "${team.team}"` : `that ${TITLES[account.cloud]} account`;
}
