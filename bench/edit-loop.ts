// Two ways of running a command on a machine, compared on what an agent does all day: change a line, run a test.
//
//   bun bench/edit-loop.ts --rounds 10 --file <path> --a "heatpipe run --" --b "other-tool run --" -- <command...>
//
// Run it in the folder. Both take turns, and who goes first changes every round. A round counts only if the output shows that
// round's own edit and the command succeeded: a quick answer about old code is worth nothing.
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rounds: { type: "string", default: "10" },
    file: { type: "string" },
    a: { type: "string" },
    b: { type: "string" },
  },
});
const { file, a, b } = values;
if (!file || !a || !b || positionals.length === 0) throw new Error("see the top of bench/edit-loop.ts");
const before = await Bun.file(file).text();
const words = (s: string) => s.split(" ").filter(Boolean);
const command = positionals.join(" ");

async function round(tool: string): Promise<number> {
  const marker = `edit ${crypto.randomUUID()}`;
  await Bun.write(file!, `${before}// ${marker}\n`);
  const start = performance.now();
  const proc = Bun.spawn([...words(tool), "sh", "-c", `tail -1 '${file}' && ${command}`], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const ms = performance.now() - start;
  if (code !== 0) throw new Error(`${tool} exited ${code}:\n${out.slice(-800)}\n${err.slice(-800)}`);
  if (!out.includes(marker)) throw new Error(`${tool} ran code without this round's edit`);
  return ms;
}

const took: Record<string, number[]> = { [a]: [], [b]: [] };
try {
  for (const tool of [a, b]) await round(tool); // (not counted: caches fill)
  for (let i = 0; i < Number(values.rounds); i++)
    for (const tool of i % 2 ? [b, a] : [a, b]) {
      const ms = await round(tool);
      took[tool]!.push(ms);
      console.log(`round ${i + 1}  ${(ms / 1000).toFixed(2)} s  ${tool}`);
    }
} finally {
  await Bun.write(file, before);
}
const s = (ms: number) => Number((ms / 1000).toFixed(2));
const sorted = (tool: string) => took[tool]!.toSorted((x, y) => x - y);
const median = (xs: number[]) => (xs[Math.floor((xs.length - 1) / 2)]! + xs[Math.ceil((xs.length - 1) / 2)]!) / 2;
console.table(
  [a, b].map((tool) => ({
    tool,
    median: s(median(sorted(tool))),
    best: s(sorted(tool)[0]!),
    worst: s(sorted(tool).at(-1)!),
  })),
);
console.log(`b takes ${(median(sorted(b)) / median(sorted(a))).toFixed(1)} times as long as a`);
