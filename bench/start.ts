// How long from asking until a command starts, with a one-line edit before each time.
//   bun bench/start.ts --rounds 10 --file <path in the current folder> [--pause 1000]
// The pause is between two commands, in ms: an agent's come seconds apart. With 0 the daemon's next connection has to be ready at once.
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    rounds: { type: "string", default: "10" },
    file: { type: "string" },
    pause: { type: "string", default: "1000" },
  },
});
if (!values.file) throw new Error("--file: which file to edit");
const before = await Bun.file(values.file).text();
const all: Record<string, number[]> = {};
try {
  for (let i = 0; i <= Number(values.rounds); i++) {
    await Bun.write(values.file, `${before}// ${i}\n`);
    await Bun.sleep(Number(values.pause));
    const r = Bun.spawnSync(["heatpipe", "run", "--timing", "--", "true"]);
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    if (i === 0) continue; // (the first fills caches on both sides)
    const line = r.stderr.toString().trim().split("\n").at(-1)!;
    for (const [, what, ms] of line.matchAll(/(\w+) (\d+) ms/g)) all[what!] = [...(all[what!] ?? []), Number(ms)];
  }
} finally {
  await Bun.write(values.file, before);
}
const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]!;
// It has started when the machine says so, which takes half a trip to get back here.
const starts = all.snapshot!.map(
  (_, i) => Math.max(all.snapshot![i]!, all.connect![i]!) + all.pack![i]! + all.wait![i]!,
);
console.log(
  `until it is known here that the command has started: median ${median(starts)} ms, worst ${Math.max(...starts)} ms`,
);
console.table(Object.entries(all).map(([part, ms]) => ({ part, median: median(ms), worst: Math.max(...ms) })));
