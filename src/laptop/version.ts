import { statSync } from "node:fs";
import path from "node:path";
import runnerFile from "../../dist/runner.js" with { type: "file" };
import { SPEAKS } from "../shared/protocol.ts";

const isCompiled = () => Bun.main.startsWith("/$bunfs") || Bun.main.startsWith("B:/~BUN");
/** How heatpipe is started, for starting its daemon. Never whatever program happens to use this: a test's would start itself, which
 * asks for a daemon too, and so on without end. */
export const ownCommand = (): string[] =>
  isCompiled() ? [process.execPath] : [process.execPath, path.resolve(import.meta.dir, "../cli.ts")];

/** Whether a program is where npx, bunx and the like keep what they fetch. It can be gone tomorrow, and with it the check that deletes
 * forgotten machines, and what the stand-ins start. */
export const isKeptForAWhile = (program = process.execPath): boolean =>
  /\/(_npx|\.?bunx-\d+[^/]*|dlx|dlx-[^/]*)\//.test(program);

/** What it says to a daemon and a runner, as a number. With the same one, two versions work together. */
export const speaks = (): number => Number(process.env.HEATPIPE_SPEAKS ?? SPEAKS);

declare const HEATPIPE_RELEASE: string | undefined;
/** For people: the git tag this was built from, which scripts/build.sh puts in. */
export const release = (): string => (typeof HEATPIPE_RELEASE === "undefined" ? "dev" : HEATPIPE_RELEASE);

/** Tells this heatpipe from an older or newer one, also from another build of the same release. */
export function version(): string {
  if (process.env.HEATPIPE_VERSION) return process.env.HEATPIPE_VERSION;
  const s = statSync(isCompiled() ? process.execPath : Bun.main);
  return `${release()}-${s.size}-${Math.round(s.mtimeMs)}`; // (an installer may give every file the same time)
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
