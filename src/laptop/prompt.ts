import { createReadStream } from "node:fs";
import readline from "node:readline";

/** Someone sits at a terminal and can be asked. */
export type Asker = {
  /** What they typed, or `usual` if they only pressed Enter. `hidden`: it isn't shown. */
  ask(question: string, o?: { usual?: string; hidden?: boolean }): Promise<string>;
  yes(question: string): Promise<boolean>;
  /** Forgets the lines that were typed or pasted before anybody asked. */
  forget(): void;
  close(): void;
};

/** Null without a terminal: an agent, a pipe, cron. `past`: stdin is something else, so the terminal itself is opened. */
export function openAsker(o: { past?: boolean } = {}): Asker | null {
  if (!process.stderr.isTTY || !(o.past || process.stdin.isTTY)) return null;
  const input = o.past ? createReadStream("/dev/tty") : process.stdin;
  const echo = (on: boolean) =>
    Bun.spawnSync(["stty", on ? "echo" : "-echo"], { stdin: o.past ? Bun.file("/dev/tty") : "inherit" });
  const lines = readline.createInterface({ input, terminal: false });
  const typed: string[] = [];
  let waiting: ((line: string | null) => void) | null = null;
  let over = false;
  lines.on("line", (line) => {
    if (waiting) waiting(line);
    else typed.push(line);
  });
  lines.on("close", () => {
    over = true;
    waiting?.(null);
  });
  const next = () =>
    new Promise<string | null>((done) => {
      const first = typed.shift();
      if (first !== undefined || over) return done(first ?? null);
      waiting = (line) => {
        waiting = null;
        done(line);
      };
    });
  const showAgain = () => void echo(true);
  const self: Asker = {
    async ask(question, { usual, hidden } = {}) {
      if (hidden) {
        process.on("exit", showAgain);
        echo(false); // (before the question: it may be answered by a paste)
      }
      process.stderr.write(`${question}${usual ? ` [${usual}]` : ""} `);
      const line = await next();
      if (hidden) {
        showAgain();
        process.off("exit", showAgain);
        process.stderr.write("\n");
      }
      if (line === null)
        throw new Error("There was no answer, so heatpipe stopped. Run the command again to continue.");
      return line.trim() || (usual ?? "");
    },
    yes: async (question) => /^(y(es)?)?$/i.test(await self.ask(`${question} [Y/n]`)),
    forget: () => void typed.splice(0),
    close: () => lines.close(),
  };
  return self;
}
