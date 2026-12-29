import { AwayError, lookAtBox, removeBox } from "../laptop/box.ts";
import { isCloud, readAccounts } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { clean, cut } from "../status/sheet.ts";
import { say, tilde, UsageError } from "./common.ts";

/** Takes heatpipe off a machine of one's own: its container and what is in it. Only the one that this laptop has in its record. */
export async function removeCommand(args: string[]): Promise<number> {
  const force = args.includes("--force");
  const [name, more] = args.filter((a) => a !== "--force");
  if (!name || more || name.startsWith("-")) throw new UsageError("heatpipe remove [--force] ACCOUNT");
  const all = await readAccounts(configDir());
  const a = all.find((x) => x.name === name);
  if (!a) {
    const own = all.filter((x) => !isCloud(x)).map((x) => `heatpipe remove ${x.name}`);
    throw new Error(`There is no account "${name}"${own.length > 0 ? `. Your accounts: ${own.join(", ")}` : "."}`);
  }
  if (isCloud(a))
    throw new Error(
      `"${name}" is a cloud account. Its machine is deleted automatically, or right away with heatpipe down.`,
    );

  const db = openDb(stateRoot());
  const known = db.box(name);
  if (!known) throw new Error(`This laptop has no record of a container on ${a.host}, so there is nothing to remove.`);
  if (known.host !== a.host)
    throw new Error(
      `This laptop's container is on ${known.host}, but the account now says ${a.host}. To remove it, set host = "${known.host}" again.`,
    );
  const { box } = await lookAtBox(a, null).catch((e) => {
    if (e instanceof AwayError) throw new Error(`${e.message}. The machine has to be on for this.`);
    throw e;
  });
  if (box?.id !== known.id) {
    db.setBox(name, null);
    throw new Error(
      box
        ? `The container on ${a.host} isn't the one in this laptop's record, so heatpipe doesn't remove it. To use the new one, run heatpipe init.`
        : `The container on ${a.host} no longer exists, so there is nothing to remove.`,
    );
  }

  const running = db.openRuns(`host:${a.name}:${a.host}`).map((r) => `"${cut(clean(r.command), 200)}"`);
  const what = [
    `This removes heatpipe's container from ${a.host}, including its packages and caches. Your own files are not touched.`,
    ...(box.laptops > 1
      ? [`${box.laptops} laptops have used it, and none of them will be able to use it any more.`]
      : []),
    ...(running.length > 0 ? [`It is running ${running.join(", ")}.`] : []),
  ].join(" ");
  if (!force) {
    if (!process.stdin.isTTY || !process.stderr.isTTY)
      throw new Error(`${what} Use --force to remove it without confirmation.`);
    if (!/^y(es)?$/i.test(prompt(`${what} Remove it? [y/N]`) ?? "")) return 1;
  }
  await removeBox(a, box.id);
  db.setBox(name, null);
  say(
    `heatpipe: removed from ${a.host}. [accounts.${name}] is still in ${tilde(`${configDir()}/config.toml`)}. Delete that section`,
  );
  say("heatpipe: if you no longer need the machine, or run heatpipe init to install heatpipe there again");
  return 0;
}
