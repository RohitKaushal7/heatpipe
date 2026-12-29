import { readFileSync } from "node:fs";
import type { Size } from "../shared/protocol.ts";

const CTRL_C = 3;
/** With stty, because setRawMode leaves the output's processing on: every newline would then also go back to the line's start, and
 * a program that draws the screen itself counts on it not to. */
const stty = (...args: string[]) =>
  Bun.spawnSync(["stty", ...args], { stdin: "inherit" })
    .stdout.toString()
    .trim();
export const hasTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/** Whether this was started with & in a terminal, whose input is then for others. */
export function isInBackground(): boolean {
  if (!process.stdin.isTTY) return false;
  if (process.platform === "linux") {
    const stat = readFileSync("/proc/self/stat", "utf8");
    // The name in brackets may hold anything. After it: the state, the parent, our group, the session, the terminal, its group.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[2] !== rest[5];
  }
  const said = Bun.spawnSync(["ps", "-o", "pgid=,tpgid=", "-p", `${process.pid}`]).stdout.toString();
  const [own, its] = said.trim().split(/\s+/);
  return own !== its;
}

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
    /** What is typed. While nobody is there to take a Ctrl-C, before the program has started or with the machine away, it means us. */
    typed: (isThere: () => boolean, leave: () => void) =>
      Bun.stdin.stream().pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, to) {
            if (!isThere() && chunk.includes(CTRL_C)) leave();
            else to.enqueue(chunk);
          },
        }),
      ),
  };
}
