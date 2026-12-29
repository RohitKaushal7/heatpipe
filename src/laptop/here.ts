import { existsSync } from "node:fs";
import { constants } from "node:os";
import { isInBackground } from "./terminal.ts";

/** What everything that waits for a Ctrl-C or a Ctrl-Z in this terminal hears of by itself. */
const hasTerminal = () => [process.stdin, process.stdout, process.stderr].some((s) => s.isTTY) && !isInBackground();

/** What the shell opened for the command besides its three streams, as for <(…): the stand-in says so. */
function opened(): (number | null)[] {
  const all = (process.env.HEATPIPE_OPEN ?? "").split(" ").filter(Boolean).map(Number);
  delete process.env.HEATPIPE_OPEN;
  const last = Math.max(2, ...all.filter((n) => existsSync(`/proc/self/fd/${n}`)));
  return Array.from({ length: last - 2 }, (_, i) => (all.includes(i + 3) ? i + 3 : null));
}

/** Runs a command on the laptop, as if heatpipe hadn't been asked: its own streams, its exit code, and signals passed on.
 * `low`: it gives way to everything else. */
export async function runHere(argv: string[], o: { low?: boolean } = {}): Promise<number> {
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeAllListeners(s);
  const nice = o.low ? Bun.which("nice") : null;
  const found = Bun.which(argv[0]!);
  if (!found) {
    process.stderr.write(`${argv[0]}: command not found\n`);
    return 127;
  }
  const child = Bun.spawn([...(nice ? [nice, "-n", "10"] : []), found, ...argv.slice(1)], {
    argv0: nice ? undefined : argv[0],
    env: process.env, // (else it would be the one this was started with, HEATPIPE_OPEN and all)
    stdio: ["inherit", "inherit", "inherit", ...opened()],
  });
  // A Ctrl-C reaches the command as well as this. Passed on, it would be two, and many programs stop at once at the second.
  process.on("SIGINT", () => {
    if (!hasTerminal()) child.kill("SIGINT");
  });
  for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => child.kill(s));
  const code = await child.exited;
  const by = child.signalCode;
  if (!by) return code;
  endBy(by);
  return 128 + constants.signals[by as keyof typeof constants.signals];
}

let ending: "SIGINT" | "SIGTERM" | "SIGHUP" | null = null;
/** heatpipe itself is to end by this signal, as its command did: a shell's loop stops then, and would go on after a mere exit
 * code. For the signals that people and other programs end commands with. */
export function endBy(signal: string | number | null): void {
  if (signal === "SIGINT" || signal === "SIGTERM" || signal === "SIGHUP") ending = signal;
}
/** The end of this process. */
export function leave(code: number): void {
  if (ending) {
    process.removeAllListeners(ending);
    process.kill(process.pid, ending);
  }
  process.exit(code);
}
