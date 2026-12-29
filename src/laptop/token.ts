import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { stateRoot } from "./places.ts";

// A cloud token can delete everything in its account. It is in the system's keychain, or where there is none in a file only
// this user can read, and never in a config file, an argument, a log or on a machine.

const SERVICE = "heatpipe";
const useKeychain = () => process.env.HEATPIPE_KEYCHAIN !== "off";
function fileOf(name: string): string {
  if (!/^[\w][\w.-]*$/.test(name)) throw new Error(`"${name}" isn't a valid name for a token`);
  return path.join(stateRoot(), "tokens", name);
}

/** Says where it went: "keychain", or the file. */
export async function saveToken(name: string, token: string): Promise<"keychain" | (string & {})> {
  const file = fileOf(name);
  if (useKeychain()) {
    try {
      await Bun.secrets.set({ service: SERVICE, name, value: token });
      if ((await Bun.secrets.get({ service: SERVICE, name })) === token) {
        await rm(file, { force: true });
        return "keychain";
      }
    } catch {} // (no keychain here, or it is locked)
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(file), 0o700);
  const part = `${file}.${crypto.randomUUID().slice(0, 8)}`;
  await writeFile(part, token, { mode: 0o600 });
  await rename(part, file);
  return file;
}

export async function readToken(name: string): Promise<string | null> {
  const file = Bun.file(fileOf(name));
  if (await file.exists()) return (await file.text()).trim();
  if (!useKeychain()) return null;
  return Bun.secrets.get({ service: SERVICE, name }).catch(() => null);
}

export async function deleteToken(name: string): Promise<void> {
  await rm(fileOf(name), { force: true });
  if (useKeychain()) await Bun.secrets.delete({ service: SERVICE, name }).catch(() => {});
}
