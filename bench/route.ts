// Whether commands give the same on the machine as on the laptop: runs each one in both places and says what differs. In a folder
// without changes, since it puts back what a command changed.
//   bun bench/route.ts <file with one command a line>
//   bun bench/route.ts --start "<a quick heavy command>"     how much later a caught command starts than one sent by hand
import { homedir } from "node:os";
import path from "node:path";

const HOOK = path.join(process.env.HEATPIPE_SHARE || path.join(homedir(), ".local/share/heatpipe"), "hook.sh");
const [first, second] = process.argv.slice(2);
if (!first) throw new Error("Which commands? A file with one a line.");

async function typed(command: string, env: Record<string, string> = {}) {
  const start = performance.now();
  const proc = Bun.spawn(["bash", "-c", `. '${HOOK}'; ${command}`], {
    ...{ env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code, ms: performance.now() - start };
}
const git = async (...args: string[]) => (await new Response(Bun.spawn(["git", ...args]).stdout).text()).trimEnd();
/** Without what differs between any two runs: times, numbers of processes, colours. */
const lines = (text: string) =>
  Bun.stripANSI(text)
    .replace(/\d+(\.\d+)?\s?(ms|s|min)\b/g, "<time>")
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("heatpipe: "))
    .sort();
const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]!;

if (first === "--start") {
  if (!second) throw new Error("--start: which command?");
  const [caught, sent]: [number[], number[]] = [[], []];
  for (let i = 0; i <= 20; i++) {
    const [a, b] = [await typed(second), await typed(`heatpipe run -- ${second}`)];
    if (i > 0) caught.push(a.ms) && sent.push(b.ms); // (the first fills caches)
  }
  console.log(`median of 20: caught ${median(caught).toFixed(0)} ms, sent by hand ${median(sent).toFixed(0)} ms`);
} else {
  if (await git("status", "--porcelain")) throw new Error("This folder has changes. Use a fresh worktree.");
  const putBack = async () => {
    await git("checkout", "-q", ".");
    await git("clean", "-fdq"); // (what git ignores stays)
  };
  const table = [];
  for (const command of (await Bun.file(first).text()).split("\n").filter((l) => l.trim() && !l.startsWith("#"))) {
    const got = [];
    for (const env of [{ HEATPIPE: "off" }, {}]) {
      const r = await typed(command, env as Record<string, string>);
      got.push({ ...r, files: `${await git("status", "--porcelain")}\n${Bun.hash(await git("diff"))}` });
      await putBack();
    }
    const [here, there] = got as [(typeof got)[0], (typeof got)[0]];
    const [a, b] = [lines(here.out + here.err), lines(there.out + there.err)];
    const only = [
      ...a.filter((l) => !b.includes(l)).map((l) => `  here:  ${l.slice(0, 160)}`),
      ...b.filter((l) => !a.includes(l)).map((l) => `  there: ${l.slice(0, 160)}`),
    ];
    table.push({
      command: command.slice(0, 60),
      ...{ "exit here": here.code, there: there.code, "lines here": a.length, "lines there": b.length },
      ...{ files: here.files === there.files ? "same" : "DIFFER", "s here": +(here.ms / 1000).toFixed(1) },
      "s there": +(there.ms / 1000).toFixed(1),
    });
    if (only.length > 0) console.log(`${command}\n${only.slice(0, 12).join("\n")}`);
    const said = there.err.split("\n").filter((l) => l.startsWith("heatpipe: "));
    if (said.length > 0) console.log(said.map((l) => `  ${l}`).join("\n"));
  }
  console.table(table);
}
