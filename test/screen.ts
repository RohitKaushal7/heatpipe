import { Terminal } from "@xterm/headless";

/** What a terminal shows of all that was written to it, as text. */
export async function screenOf(written: string, cols = 101, rows = 33): Promise<string[]> {
  const t = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 1000 });
  await new Promise<void>((done) => t.write(written, done));
  const all = Array.from({ length: t.buffer.active.length }, (_, i) =>
    t.buffer.active.getLine(i)!.translateToString(true).trimEnd(),
  );
  t.dispose();
  while (all.length > 0 && all.at(-1) === "") all.pop();
  return all;
}
