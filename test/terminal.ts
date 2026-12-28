import path from "node:path";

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
    type: (text: string) => void t.write(text),
    resize: (cols: number, rows: number) => void t.resize(cols, rows),
    seen: () => seen,
    async until(text: string | RegExp, ms = 15_000) {
      for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25))
        if (typeof text === "string" ? seen.includes(text) : text.test(seen)) return;
        else if (proc.exitCode !== null) break;
      throw new Error(`${text} never came:\n${seen}`);
    },
    /** Waits for this question, and answers it. */
    async answer(question: string | RegExp, text: string, ms?: number) {
      await self.until(question, ms);
      self.type(`${text}\r`);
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
