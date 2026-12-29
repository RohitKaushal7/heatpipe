import path from "node:path";
import { screenOf } from "./screen.ts";

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");

/** heatpipe in a terminal of its own, as a person sits before it. `sh` first, so that the terminal's state can be asked for
 * before and after. */
export function terminal(
  env: Record<string, string | undefined>,
  cwd: string,
  args: string[],
  o: { cols?: number; rows?: number; before?: string } = {},
) {
  let seen = "";
  let answered = 0; // (how much of it was there when something was last typed)
  const command = [process.execPath, CLI, ...args].map((a) => `'${a}'`).join(" ");
  const script = `stty -g; ${o.before ?? ""} ${command}; echo "ended $?"; stty -g`;
  const proc = Bun.spawn(["sh", "-c", script], {
    ...{ cwd, env: env as Record<string, string> },
    terminal: {
      ...{ cols: o.cols ?? 101, rows: o.rows ?? 33 },
      data(_, bytes) {
        seen += Buffer.from(bytes).toString();
      },
    },
  });
  const t = proc.terminal!;
  const self = {
    proc,
    type(text: string) {
      answered = seen.length;
      t.write(text);
    },
    resize: (cols: number, rows: number) => void t.resize(cols, rows),
    seen: () => seen,
    /** Without colours, and from the last thing that was typed on if `from` says so. */
    text: (from = 0) => Bun.stripANSI(seen.slice(from)),
    /** What is on it now, and what has scrolled off. */
    screen: async () => (await screenOf(seen, o.cols, o.rows)).join("\n"),
    async until(text: string | RegExp, ms = 15_000, from = 0) {
      const has = (all: string) => (typeof text === "string" ? all.includes(text) : text.test(all));
      for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25))
        if (has(self.text(from)) || (from === 0 && has(seen))) return;
        else if (proc.exitCode !== null) break;
      throw new Error(`${text} never came:\n${await self.screen()}`);
    },
    /** Waits for this question, asked since the last answer, and answers it. */
    async answer(question: string | RegExp, text: string, ms?: number) {
      await self.until(question, ms, answered);
      self.type(`${text}\r`);
    },
    /** A key, or a few, without Enter. */
    async press(question: string | RegExp, keys: string, ms?: number) {
      await self.until(question, ms, answered);
      self.type(keys);
    },
    async end() {
      await proc.exited;
      const modes = seen.match(/^[0-9a-f]+(:[0-9a-f]+)+\r?$/gm) ?? [];
      return {
        code: Number(seen.match(/ended (\d+)/)?.[1]),
        sameTerminal: modes.length === 2 && modes[0] === modes[1],
      };
    },
  };
  return self;
}
export const [UP, DOWN] = ["\x1b[A", "\x1b[B"];
