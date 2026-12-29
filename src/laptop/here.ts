import { constants } from "node:os";
import { isInBackground } from "./terminal.ts";

/** What everything that waits for a Ctrl-C or a Ctrl-Z in this terminal hears of by itself. */
const hasTerminal = () => [process.stdin, process.stdout, process.stderr].some((s) => s.isTTY) && !isInBackground();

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
    stdio: ["inherit", "inherit", "inherit"],
  });
  // A Ctrl-C reaches the command as well as this. Passed on, it would be two, and many programs stop at once at the second.
  process.on("SIGINT", () => {
    if (!hasTerminal()) child.kill("SIGINT");
  });
  for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => child.kill(s));
  const code = await child.exited;
  const by = child.signalCode;
  return by ? 128 + constants.signals[by as keyof typeof constants.signals] : code;
}
