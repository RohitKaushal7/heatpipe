import { statSync } from "node:fs";
import runnerFile from "../../dist/runner.js" with { type: "file" };

const isCompiled = () => Bun.main.startsWith("/$bunfs") || Bun.main.startsWith("B:/~BUN");
/** How this program is started, for starting it once more. */
export const ownCommand = (): string[] => (isCompiled() ? [process.execPath] : [process.execPath, Bun.main]);

/** Tells this heatpipe from an older or newer one. A daemon and a command of two versions don't talk to each other. */
export function version(): string {
  if (process.env.HEATPIPE_VERSION) return process.env.HEATPIPE_VERSION;
  const s = statSync(isCompiled() ? process.execPath : Bun.main);
  return `${s.size}-${Math.round(s.mtimeMs)}`;
}

let runner: Promise<{ bytes: Uint8Array; version: string }> | null = null;
/** The program for the machine's side, and its version: what it says, hashed. */
export function ownRunner(): Promise<{ bytes: Uint8Array; version: string }> {
  runner ??= Bun.file(process.env.HEATPIPE_RUNNER || runnerFile)
    .bytes()
    .then((bytes) => ({ bytes, version: new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16) }));
  return runner;
}

/** Whether it was told to keep its things elsewhere, as in tests. Then it leaves the user's systemd alone. */
export const isElsewhere = (): boolean =>
  ["HEATPIPE_STATE", "HEATPIPE_CONFIG", "HEATPIPE_SOCKETS"].some((k) => process.env[k]);
