import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import path from "node:path";

export const configDir = () =>
  process.env.HEATPIPE_CONFIG || path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "heatpipe");
export const stateRoot = () =>
  process.env.HEATPIPE_STATE ||
  path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "heatpipe");

/** What shells read: the stand-ins and the hook that puts them in PATH. A heatpipe that was told to keep its things elsewhere,
 * as in tests, keeps these there too: what is in it comes from its configuration. */
export function shareDir(): string {
  if (process.env.HEATPIPE_SHARE) return process.env.HEATPIPE_SHARE;
  if (process.env.HEATPIPE_CONFIG || process.env.HEATPIPE_STATE) return path.join(stateRoot(), "share");
  return path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local/share"), "heatpipe");
}

/** Is there while heatpipe is turned off. The stand-ins look for it, and a desktop's bar watches it. */
export const offFile = (share = shareDir()) => path.join(share, "off");

/** Where the sockets are. Short, because a socket's path may have 107 bytes and no more, and closed to others, because whoever
 * can open one can run commands on the machine. */
export function socketDir(): string {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const dir =
    process.env.HEATPIPE_SOCKETS || (runtime ? path.join(runtime, "heatpipe") : `/tmp/heatpipe-${process.getuid!()}`);
  try {
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700); // (whatever the umask is)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.uid !== process.getuid!() || (s.mode & 0o077) !== 0)
    throw new Error(
      `heatpipe keeps its sockets in ${dir}, but other users have access to that folder. Remove it and try again.`,
    );
  return dir;
}

/** What the daemon keeps up to date for a desktop that shows it. In memory, and in a folder that is there from the login on: who watches
 * it may have started before heatpipe ever ran. */
export function glanceFile(): string {
  const { HEATPIPE_SOCKETS: own, XDG_RUNTIME_DIR: runtime } = process.env;
  return path.join(own || !runtime ? socketDir() : runtime, "heatpipe.json");
}

/** What tells this computer from another, also from one that has a copy of its files. */
async function thisComputer(): Promise<string> {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    const id = await readFile(file, "utf8").catch(() => "");
    if (id.trim()) return id.trim();
  }
  if (process.platform === "darwin") {
    const r = Bun.spawnSync(["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"]);
    const id = r.stdout.toString().match(/"IOPlatformUUID" = "([^"]+)"/)?.[1];
    if (id) return id;
  }
  return hostname();
}

/** Eight letters and digits that tell this laptop's machines from another's in the same cloud account. Kept with the
 * configuration, so that machines are still known as ours when the state folder was wiped, and under a name of this computer's
 * own, since that folder may be synced to others. */
export async function laptopId(computer?: string): Promise<string> {
  const name = new Bun.CryptoHasher("sha256")
    .update(computer ?? (await thisComputer()))
    .digest("hex")
    .slice(0, 8);
  const file = path.join(configDir(), `laptop-id.${name}`);
  const read = async () => (await readFile(file, "utf8").catch(() => "")).trim() || null;
  if (!(await read())) await rename(path.join(configDir(), "laptop-id"), file).catch(() => {}); // (its name before)
  const known = await read();
  if (known) {
    if (!/^[a-z0-9]{8}$/.test(known)) throw new Error(`${file} should hold eight letters and digits`);
    return known;
  }
  await mkdir(configDir(), { recursive: true });
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => chars[b % chars.length]).join("");
  const part = `${file}.${crypto.randomUUID().slice(0, 8)}`;
  await writeFile(part, `${id}\n`);
  await link(part, file).catch(() => {}); // (whole or not at all, and the first one counts)
  await rm(part, { force: true });
  return (await read())!;
}
