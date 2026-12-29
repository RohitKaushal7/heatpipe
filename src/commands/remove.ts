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
    throw new Error(`There is no account "${name}"${own.length > 0 ? `. There is: ${own.join(", ")}` : "."}`);
  }
  if (isCloud(a))
    throw new Error(`"${name}" is an account in a cloud. heatpipe down deletes its machine, and it goes by itself.`);

  const db = openDb(stateRoot());
  const known = db.box(name);
  if (!known)
    throw new Error(`This laptop has no container on ${a.host} in its record, so there is nothing to remove.`);
  if (known.host !== a.host)
    throw new Error(
      `The container in this laptop's record is on ${known.host}, and the account says ${a.host} by now. Set host = "${known.host}" again to remove it.`,
    );
  const { box } = await lookAtBox(a, null).catch((e) => {
    if (e instanceof AwayError) throw new Error(`${e.message}. It has to be on for this.`);
    throw e;
  });
  if (box?.id !== known.id) {
    db.setBox(name, null);
    throw new Error(
      box
        ? `The container on ${a.host} isn't the one that this laptop has in its record, so it stays. heatpipe init goes on with the new one.`
        : `There is no container on ${a.host} any more, so there is nothing to remove.`,
    );
  }

  const running = db.openRuns(`host:${a.name}:${a.host}`).map((r) => `"${cut(clean(r.command), 200)}"`);
  const what = [
    `This removes heatpipe's container from ${a.host}, with the packages and caches in it. Your own files stay as they are.`,
    ...(box.laptops > 1 ? [`${box.laptops} laptops have used it, and this takes it from all of them.`] : []),
    ...(running.length > 0 ? [`It is running ${running.join(", ")}.`] : []),
  ].join(" ");
  if (!force) {
    if (!process.stdin.isTTY || !process.stderr.isTTY)
      throw new Error(`${what} Use --force to remove it without being asked.`);
    if (!/^y(es)?$/i.test(prompt(`${what} Remove it? [y/N]`) ?? "")) return 1;
  }
  await removeBox(a, box.id);
  db.setBox(name, null);
  say(
    `heatpipe: gone from ${a.host}. [accounts.${name}] is still in ${tilde(`${configDir()}/config.toml`)}: take it out`,
  );
  say("heatpipe: if you're done with that machine, or run heatpipe init to put heatpipe there again");
  return 0;
}
