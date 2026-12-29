import { type Cloud, CloudRefused } from "../laptop/cloud.ts";
import { openCloud } from "../laptop/clouds.ts";
import { type NewKey, newKey, readPaste, setupBlock } from "../laptop/oracle-setup.ts";
import { deleteToken, readToken, saveToken } from "../laptop/token.ts";
import { type Guide, words } from "./guide.ts";
import { copy, openPage, read } from "./outside.ts";

// Letting heatpipe into an account at Oracle. There is no page for it, so somebody has to paste a script into Oracle's own terminal as the
// administrator of their whole account. They only should if they know what it does, so that is said first.

const SHELL = "https://cloud.oracle.com/?cloudshell=true";
const { ink, soft, dim, good } = words;

const CREATES: [string, string][] = [
  ["a compartment", "a folder for heatpipe's machines and disks, apart from everything else you have"],
  [
    "a user",
    "for heatpipe on this laptop. It has no password, works only in that folder, and can see your account's limits",
  ],
  ["a rule", "that lets a machine there stop itself, so that it doesn't cost money while you're away"],
  ["a network", "so that those machines can reach the internet"],
];
const PARTS = ["tenancy", "user", "compartment", "subnet", "region", "ads"];

/** Where a token or key went, as a person would say it. */
export const whereItIs = (what: string, where: string, tilde: (file: string) => string): string =>
  where === "keychain"
    ? `${what} is in your system keychain`
    : `${what} is in ${tilde(where)}, which only you can read`;

/** Has a person let heatpipe in, and gives the cloud with a key that works. The key is kept until then, so that run again it is still the
 * one that was pasted. `isWrong` says what is wrong with an account that can be reached, if anything. */
export async function oracleKeyFor(
  name: string,
  guide: Guide,
  o: { tilde(file: string): string; isWrong(cloud: Cloud): Promise<string | null> },
): Promise<Cloud> {
  const pending = `${name}-pending`;
  let key = JSON.parse((await readToken(pending)) ?? "null") as NewKey | null;
  if (!key) {
    key = newKey();
    await saveToken(pending, JSON.stringify(key));
  }
  const got = await paste(guide, key);
  const token = JSON.stringify(got);
  const cloud = openCloud({ cloud: "oracle", size: "" }, token);
  const checking = guide.working("Checking the key", { about: "Oracle can take a few minutes to accept a new one" });
  try {
    const wrong = (await onceKnown(cloud)) ?? (await o.isWrong(cloud));
    if (wrong) throw new Error(`${wrong} Nothing was saved. Run heatpipe init again.`);
    const where = await saveToken(name, token);
    await deleteToken(pending);
    checking.end(["Account", `${name}, in ${got.region}`, whereItIs("the key", where, o.tilde)]);
  } finally {
    checking.end(null);
  }
  return cloud;
}

/** Until all that the script prints has been pasted. */
async function paste(guide: Guide, key: NewKey) {
  const script = setupBlock(key);
  let isCopied = await copy(script);
  let text = "";
  for (;;) {
    const answer = await guide.paste({
      title: "Let heatpipe into your Oracle account",
      about: [
        "Oracle has no page for this, so a small script does it. It creates four things, all named heatpipe:",
        "",
        ...CREATES.map(([what, why]) => `  ${ink(what.padEnd(15))}${soft(why)}`),
        "",
        `${ink("It starts no machine, costs nothing, and leaves everything you already have alone.")} To lock heatpipe out later, delete the user heatpipe.`,
      ],
      text,
      shown: (now) => [
        `${good("1")}  ${ink("Open Cloud Shell")}${soft(", Oracle's terminal in your browser, and wait for its prompt.")}`,
        `${good("2")}  ${ink("Paste the script there and press Enter.")} ${soft(
          isCopied === "copied"
            ? "It's on your clipboard already. It takes about a minute."
            : "heatpipe asked your terminal to copy it. If nothing is pasted, press s and copy it from there.",
        )}`,
        `${good("3")}  ${ink("Copy the six lines it prints at the end, and paste them here.")}`,
        "",
        `   ${parts(now, key)}`,
        "",
        dim("Oracle sends an activation email for the new user. You can ignore it."),
      ],
      isDone: (now) => "key" in readPaste([now], key),
      press: [
        { key: "o", does: "open Cloud Shell", run: () => void openPage(SHELL) },
        { key: "c", does: "copy the script again", run: () => "copy" },
        { key: "s", does: "read the script first", run: () => "read" },
      ],
    });
    ({ text } = answer);
    if (answer.pressed === "copy") isCopied = await copy(script);
    else if (answer.pressed === "read") await read(script);
    else {
      const all = readPaste([text], key);
      if ("key" in all) return all.key;
    }
  }
}
/** Which of the six lines have come, and whole. */
function parts(text: string, key: NewKey): string {
  const read = readPaste([text], key);
  const missing = "key" in read ? [] : read.missing;
  const isCut = (p: string) => new RegExp(`\\b${p}=`).test(text);
  return PARTS.map((p) => {
    if (!missing.includes(p)) return `${good("✓")} ${soft(p)}`;
    return isCut(p) ? `${words.bad("✗")} ${soft(p)}` : `${dim("·")} ${dim(p)}`;
  }).join("   ");
}

/** Some of Oracle's servers refuse a new key for minutes while others take it already, and what it may do becomes known bit by bit. So it
 * is tried until it has been right a few times in a row. Null then, or what is still wrong. */
async function onceKnown(cloud: Cloud): Promise<string | null> {
  let since = performance.now();
  let before = 0;
  let wait = 1000;
  for (let good = 0; good < 3; ) {
    let wrong: string | null = null;
    let patience = 3 * 60_000;
    try {
      const lacks = await cloud.missing();
      if (lacks.length > 0) wrong = `This key is missing some permissions: ${lacks.join(", ")}.`;
    } catch (e) {
      if (!(e instanceof CloudRefused)) throw e;
      wrong = e.message;
      if (e.status === 401) patience = 10 * 60_000;
    }
    if (!wrong) {
      good++;
      continue;
    }
    // (first it isn't known, and then what it may do isn't: each has its own time)
    if (patience !== before) since = performance.now();
    before = patience;
    if (performance.now() - since > patience) return wrong;
    good = 0;
    await Bun.sleep(wait);
    wait = Math.min(wait * 2, 10_000);
  }
  return null;
}
