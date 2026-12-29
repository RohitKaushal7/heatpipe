/** What follows an escape and isn't about the screen: titles, questions to the terminal, sets of letters. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what a terminal gets
const OTHER = /^(?:[\]P_^X][\s\S]*?(?:\x07|\x1b\\)|[()#%][\s\S]|[^[\]P_^X])/;

/** What a terminal shows after these bytes: as much of one as a full-screen program needs. Colours are dropped. */
function makeScreen(cols: number, rows: number) {
  const grid = Array.from({ length: rows }, () => Array<string>(cols).fill(" "));
  let [x, y, held] = [0, 0, ""];
  const wipe = (line: string[], from = 0, to = cols) => line.fill(" ", from, to);
  const order = (args: string, what: string) => {
    const [a = 0, b = 0] = args.split(";").map(Number);
    if (what === "H" || what === "f") [y, x] = [Math.max(1, a) - 1, Math.max(1, b) - 1];
    else if (what === "G") x = Math.max(1, a) - 1;
    else if (what === "A") y = Math.max(0, y - Math.max(1, a));
    else if (what === "B") y = Math.min(rows - 1, y + Math.max(1, a));
    else if (what === "C") x += Math.max(1, a);
    else if (what === "D") x = Math.max(0, x - Math.max(1, a));
    else if (what === "K") wipe(grid[y]!, a === 0 ? x : 0, a === 1 ? x + 1 : cols);
    else if (what === "l" && args === "?1049") {
      // (it leaves the page: what was there before is empty here)
      for (const line of grid) wipe(line);
      [x, y] = [0, 0];
    } else if (what === "J") for (const line of grid.slice(a === 0 ? y : 0)) wipe(line);
  };
  return {
    write(text: string): void {
      let rest = held + text;
      held = "";
      while (rest) {
        if (rest[0] === "\x1b") {
          const csi = /^\[([0-9;:?<>=]*)[ -/]*([@-~])/.exec(rest.slice(1));
          const other = OTHER.exec(rest.slice(1));
          if (csi) order(csi[1]!, csi[2]!);
          if (!csi && !other) {
            held = rest; // (the rest of it is on its way)
            return;
          }
          rest = rest.slice(1 + (csi ?? other)![0].length);
          continue;
        }
        const char = String.fromCodePoint(rest.codePointAt(0)!);
        rest = rest.slice(char.length);
        if (char === "\r") x = 0;
        else if (char === "\n") y = Math.min(rows - 1, y + 1);
        else if (char >= " ") {
          const wide = Bun.stringWidth(char);
          if (x >= cols) [x, y] = [0, Math.min(rows - 1, y + 1)];
          if (grid[y] && x < cols && wide > 0) {
            grid[y]![x] = char;
            if (wide === 2 && x + 1 < cols) grid[y]![x + 1] = "";
          }
          x += wide;
        }
      }
    },
    text: () => grid.map((line) => line.join("").trimEnd()).join("\n"),
  };
}

/** A program in a terminal of its own, as a person sees and uses it. */
export function inWindow(
  cmd: string[],
  o: { cols: number; rows: number; env: Record<string, string | undefined>; cwd?: string },
) {
  const { cols, rows, cwd } = o;
  const decoder = new TextDecoder();
  const shown = makeScreen(cols, rows);
  let all = "";
  const { NO_COLOR: _, ...env } = o.env;
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...env, TERM: o.env.TERM ?? "xterm-256color" } as Record<string, string>,
    terminal: {
      ...{ cols, rows },
      data(_, bytes) {
        const text = decoder.decode(bytes, { stream: true });
        all += text;
        shown.write(text);
      },
    },
  });
  const self = {
    proc,
    /** Every byte it has written. */
    bytes: () => all,
    /** What can be seen now. */
    screen: shown.text,
    type: (keys: string) => void proc.terminal!.write(keys),
    /** Closes the window. */
    close: () => proc.terminal!.close(),
    async until(what: string | RegExp | ((screen: string) => boolean), ms = 8000): Promise<string> {
      const is =
        typeof what === "function" ? what : (s: string) => (typeof what === "string" ? s.includes(what) : what.test(s));
      for (const end = performance.now() + ms; ; await Bun.sleep(15)) {
        if (is(self.screen())) return self.screen();
        if (performance.now() > end || proc.exitCode !== null)
          throw new Error(`"${what}" never came (exit ${proc.exitCode}). The screen:\n${self.screen()}`);
      }
    },
    /** Its exit code, or "still there" after so long. */
    ends: (within = 3000): Promise<number | "still there"> =>
      Promise.race([proc.exited, Bun.sleep(within).then(() => "still there" as const)]),
  };
  return self;
}
