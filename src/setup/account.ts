import { tilde } from "../commands/common.ts";
import { distance, nearest, offered, suggestSize } from "../laptop/choose.ts";
import { type Cloud, type CloudName, CloudRefused, TITLES } from "../laptop/cloud.ts";
import { cloudOfToken, openCloud } from "../laptop/clouds.ts";
import { addAccount, type Place, readAccounts } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { readToken, saveToken } from "../laptop/token.ts";
import { cores, type Guide, words } from "./guide.ts";
import { oracleKeyFor, whereItIs } from "./oracle.ts";
import { openPage } from "./outside.ts";
import { ownMachine } from "./own.ts";
import { accountOf, configFile, nameOf, number, ownerOf, whose } from "./place.ts";

const TOKENS = "https://cloud.digitalocean.com/account/api/tokens/new";
const SCOPES: [string, string][] = [
  ["droplet", "create, read, update, delete"],
  ["image", "create, read, delete"],
  ["snapshot", "read, delete"],
  ["tag", "create, read"],
  ["ssh_key", "create, read"],
  ["account, regions, sizes, actions, vpc", "read"],
];
export const dollars = (n: number) => `$${n < 1 ? n.toFixed(2) : Number(n.toFixed(2))}`;

/** What so much money a month pays for, by the hour and by the day. */
export function lasts(limit: number, price: number): string {
  const hours = limit / price;
  const day = hours / 30;
  const all = `${Math.floor(hours).toLocaleString("en")} hours`;
  if (day >= 24) return `${all}, which is all month, day and night`;
  return day < 1
    ? `${all}, about ${Math.round(day * 60)} minutes a day`
    : `${all}, about ${Number(day.toFixed(1))} a day`;
}

/** Has a person say where this project's commands should run, and writes that down. */
export async function newAccount(place: Place, guide: Guide, o: { account: string; piped: string }): Promise<void> {
  const there = await readAccounts(configDir());
  const owner = ownerOf(place);
  const name = (o.account || owner || "own").replace(/[^\w-]+/g, "-");
  if (there.some((a) => a.name === name))
    throw new Error(
      `There is already an account "${name}", but it doesn't list ${nameOf(place)}. Allow this project with heatpipe allow ${name}, or add ${owner ? `the owner "${owner}"` : "the folder"} to it in ${configFile()}.`,
    );
  let which: CloudName = o.piped.startsWith("{") ? "oracle" : "digitalocean";
  if (!o.piped) {
    const where = await guide.choose<CloudName | "own">({
      title: "Where should your commands run?",
      about: [
        "In a cloud, heatpipe creates a machine when a command needs one, and deletes it when it has been idle. The prices are for 16 CPUs.",
        ...(there.length > 0
          ? [
              "",
              `This adds a new account for ${nameOf(place)}. To use one that you already have, press Ctrl+C and run ${there.map((a) => `heatpipe allow ${a.name}`).join(", or ")}.`,
            ]
          : []),
      ],
      rows: [
        { value: "digitalocean", name: TITLES.digitalocean, price: "$0.50 an hour", about: "ready in about a minute" },
        {
          value: "oracle",
          name: TITLES.oracle,
          price: "$0.30 an hour",
          about: "ready in 40 s, but it can run out of machines",
        },
        {
          value: "own",
          name: "My own Linux machine",
          price: "free",
          about: "a desktop at home, for example. Needs Docker and SSH",
        },
      ],
    });
    if (where === "own") return ownMachine(place, guide, { ...o, host: "" });
    which = where;
  }
  guide.settle(["Runs on", TITLES[which]]);
  const cloud = await tokenFor(name, which, guide, o.piped);
  const both = await whose(place, guide);

  const { region, size } = await chooseMachine(cloud, which, guide);
  const limit = await number(guide, {
    title: "How much may it cost a month?",
    about: ["When a month has reached this, heatpipe starts no new machine until the next one."],
    ...{ label: "$", first: 50, least: 1, most: 1_000_000 },
    beside: (typed) => (Number(typed) > 0 ? `pays for ${lasts(Number(typed), size.price)}` : "a number of dollars"),
    settled: (n) => ["Limit", `${dollars(n)} a month`, lasts(n, size.price)],
  });
  const settings = { region, size: size.slug, monthlyLimit: limit, idleMinutes: 10, maxRunHours: 6 };
  // (small, so that two of them fit in what Oracle gives everybody: a machine's own, and the one kept for the next)
  const disk = which === "oracle" ? { disk: 50 } : {};
  await addAccount(configDir(), { name, cloud: which, ...both, ...settings, ...disk });
  guide.settle(["Saved", configFile(), "you can change all of this there"]);
  if (!(await accountOf(place.root)))
    throw new Error(`${nameOf(place)} doesn't belong to any of these owners, so setup stops here.`);
}

/** The region that is closest, and a size of those it sells. */
async function chooseMachine(cloud: Cloud, which: CloudName, guide: Guide) {
  const { region, sizes } = await guide.wait(`Asking ${cloud.title} which machines it has for you`, async () => {
    const [sizes, regions] = await Promise.all([cloud.sizes(), cloud.regions()]);
    const sells = (region: string) => offered(sizes, region).some((s) => s.cpus === 16);
    const some = regions.some((r) => sells(r.slug))
      ? sells
      : (region: string) => sizes.some((s) => s.regions.includes(region));
    // (another API than the cloud's own, as in tests, has its machines nowhere)
    const isTest = process.env.HEATPIPE_DO_API || process.env.HEATPIPE_OCI_API;
    const measure = async (r: string) => (isTest ? null : distance(cloud.near(r)));
    const [region] = await nearest(regions, some, measure);
    if (!region) throw new Error(`${cloud.title} doesn't offer this account a machine in any region.`);
    return { region, sizes };
  });
  const best = suggestSize(sizes, region.slug);
  const all = offered(sizes, region.slug);
  if (!all.includes(best)) all.unshift(best);
  const away = region.ms === null ? "" : `, ${Math.round(region.ms)} ms away`;
  const size = await guide.choose({
    title: "How big should the machine be?",
    about: [
      `It will be in ${region.name}${away}, ${which === "oracle" ? "your account's own region" : "the closest region that has them"}.`,
    ],
    rows: all.map((s) => ({
      ...{ value: s, name: `${`${s.cpus} CPUs`.padStart(7)}${`${s.memory / 1024} GB`.padStart(9)}` },
      ...{ price: `${dollars(s.price)} an hour`, mark: (on: boolean) => cores(s.cpus, on) },
    })),
    first: best,
    settled: (s) => [
      "Machine",
      `${s.cpus} CPUs, ${s.memory / 1024} GB, in ${region.name}`,
      `${dollars(s.price)} an hour`,
    ],
  });
  return { region: region.slug, size };
}

/** The cloud, with a token that works and may do all that is needed. The one there is, or one that is asked for. */
export async function tokenFor(name: string, which: CloudName, guide: Guide, piped: string): Promise<Cloud> {
  const stored = await readToken(name);
  const isOther = stored !== null && cloudOfToken(stored) !== which;
  if (isOther) refuseToLeave(name, TITLES[cloudOfToken(stored)]);
  const had = piped || isOther ? null : stored; // (what is stored for one cloud is never shown to another)
  const kind = which === "oracle" ? "key" : "token";
  /** What is wrong with it, or null and all is said. */
  const check = async (cloud: Cloud, more: () => Promise<string>) => {
    const got = await guide.wait(
      `Checking the ${kind}`,
      async () => {
        const wrong = await whatIsWrong(name, cloud);
        if (wrong) return { wrong };
        const { team } = await cloud.account();
        return { wrong, team, more: await more() };
      },
      (g) => (g.wrong === null ? ["Account", `${name}${g.team ? `, team ${g.team}` : ""}`, g.more] : null),
    );
    return got.wrong?.replace(/ Run heatpipe init for a new one\.$/, "") ?? null; // (that is what they are doing)
  };
  let problem: string | null = null;
  if (had) {
    const cloud = openCloud({ cloud: which, size: "" }, had);
    problem = await check(cloud, async () => `its ${kind} works`);
    if (!problem) return cloud;
  }
  if (which === "oracle" && !piped) {
    if (problem) guide.note(problem);
    return oracleKeyFor(name, guide, { tilde, isWrong: (cloud) => whatIsWrong(name, cloud) });
  }
  for (;;) {
    const token = piped || (await askForToken(guide, problem));
    const cloud = openCloud({ cloud: which, size: "" }, token);
    problem = await check(cloud, async () => whereItIs(`the ${kind}`, await saveToken(name, token), tilde));
    if (!problem) return cloud;
    if (piped) throw new Error(`${problem} No token was saved.`);
  }
}
const { ink, soft, good } = words;
/** What a token has to be allowed to do, as DigitalOcean's page lists it. */
export const scopes = (all: [string, string][]) => {
  const longest = Math.max(...all.map(([name]) => name.length));
  return all.map(([name, may]) => `     ${ink(name.padEnd(longest + 3))}${soft(may)}`);
};
/** A token typed or pasted, that at least looks like one. */
export const hiddenToken = {
  ...{ hidden: true, label: "Token", enter: "check it" },
  wrong: (typed: string) => (/^\S{10,}$/.test(typed) ? null : "That doesn't look like a token."),
  press: [{ key: "o", does: "open that page", run: () => void openPage(TOKENS) }],
};
const askForToken = (guide: Guide, problem: string | null) =>
  guide.type({
    title: "Let heatpipe into your DigitalOcean account",
    about: [
      "It needs a token, with which it creates and deletes machines.",
      "",
      `${good("1")}  ${ink("Open the page for a new token")}${soft(`: ${TOKENS}`)}`,
      `${good("2")}  ${ink("Choose Custom Scopes, and select these:")}`,
      ...scopes(SCOPES),
      `${good("3")}  ${ink("Create it, copy it, and paste it here.")} ${soft("It isn't shown.")}`,
    ],
    ...{ ...hiddenToken, problem },
  });

/** Throws if the account still has something in the cloud that nobody could delete any more with another token. */
function refuseToLeave(account: string, where: string): void {
  const db = openDb(stateRoot());
  const left = [
    ...(db.machines(account).length > 0 ? ["a machine"] : []),
    ...(db.images(account).length > 0 ? ["a saved image"] : []),
  ];
  if (left.length === 0) return;
  throw new Error(
    `"${account}" still has ${left.join(" and ")} at ${where}, which heatpipe could no longer delete. Use another name for the new account: heatpipe init --account NAME`,
  );
}

/** Null if nothing is. */
async function whatIsWrong(account: string, cloud: Cloud): Promise<string | null> {
  try {
    const lacks = await cloud.missing();
    if (lacks.length > 0) return `This token is missing some permissions: ${lacks.join(", ")}`;
  } catch (e) {
    if (e instanceof CloudRefused) return e.message;
    throw e;
  }
  // What is there has to stay within reach: machines, and the images that nobody would know of any more.
  const db = openDb(stateRoot());
  const [now, before] = [await cloud.account(), db.team(account)];
  const isEmpty = db.machines(account).length + db.images(account).length === 0;
  // At Oracle that is only another compartment, as after setting it up anew, and with nothing left in the old one there is nothing to lose.
  if (before && before.id !== now.id && !(isEmpty && (now.team === null || before.id.includes("ocid1."))))
    return now.team
      ? `This token is for team ${now.team}, but "${account}" belongs to team ${before.name}. Create a separate account for another team: heatpipe init --account NAME`
      : `This key is for another compartment than the one that the machines and saved disks of "${account}" are in, so heatpipe could no longer delete them. Create a separate account for it: heatpipe init --account NAME`;
  for (const m of db.machines(account))
    if (m.id && m.matchedAt && !(await cloud.get(m.id)))
      return `This token is for a different team than the one ${m.name} belongs to, so heatpipe couldn't delete that machine any more.`;
  db.setTeam(account, { id: now.id, name: now.team ?? cloud.title });
  return null;
}
