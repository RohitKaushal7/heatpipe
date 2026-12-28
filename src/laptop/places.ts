import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const configDir = () =>
  process.env.HEATPIPE_CONFIG || path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "heatpipe");
export const stateRoot = () =>
  process.env.HEATPIPE_STATE ||
  path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "heatpipe");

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
    throw new Error(`heatpipe keeps its sockets in ${dir}, but others can use it. Remove it and try again.`);
  return dir;
}

/** Eight letters and digits that tell this laptop's machines from another's in the same cloud account. Kept with the
 * configuration, so that machines are still known as ours when the state folder was wiped. */
export async function laptopId(): Promise<string> {
  const file = path.join(configDir(), "laptop-id");
  const read = async () => ((await Bun.file(file).exists()) ? (await Bun.file(file).text()).trim() : null);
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
