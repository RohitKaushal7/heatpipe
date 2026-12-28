import type { Size } from "../shared/protocol.ts";

const CTRL_C = 3;
/** With stty, because setRawMode leaves the output's processing on: every newline would then also go back to the line's start, and
 * a program that draws the screen itself counts on it not to. */
const stty = (...args: string[]) =>
  Bun.spawnSync(["stty", ...args], { stdin: "inherit" })
    .stdout.toString()
    .trim();
export const hasTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/** Hands the terminal to a program on the machine: every key goes there as it is, Ctrl-C too. Given back when this process ends,
 * however it does short of being killed outright. */
export function takeTerminal() {
  const before = stty("-g");
  let back = false;
  const restore = () => {
    if (back) return;
    back = true;
    stty(before);
  };
  stty("raw", "-echo");
  process.on("exit", restore);
  return {
    restore,
    size: (): Size => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 }),
    onResize: (what: (size: Size) => void) =>
      void process.stdout.on("resize", () => what({ cols: process.stdout.columns, rows: process.stdout.rows })),
    /** What is typed. While the machine is away nobody there can take a Ctrl-C, so then it means us. */
    typed: (isAway: () => boolean, leave: () => void) =>
      Bun.stdin.stream().pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, to) {
            if (isAway() && chunk.includes(CTRL_C)) leave();
            else to.enqueue(chunk);
          },
        }),
      ),
  };
}
