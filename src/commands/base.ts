import { needMachine } from "../laptop/ask.ts";
import { aboutBase, buildBaseOn, mainBase, readyBase } from "../laptop/base.ts";
import { resolveProject } from "../laptop/config.ts";
import { configDir } from "../laptop/places.ts";
import { raise, say } from "./common.ts";
import { refuseWhenOff } from "./turn.ts";

/** `heatpipe base build`: a new one of the main branch as it is now. What a run lacks, the daemon builds. */
export async function buildBase(args: string[]): Promise<number> {
  if (args.length > 0) raise(`heatpipe base build doesn't take ${args[0]}`);
  await refuseWhenOff();
  const p = await resolveProject(process.cwd(), configDir());
  if (!p.project.base)
    raise(`${p.project.name} has no [base] section in its configuration, so there is nothing to build.`);
  const want = await mainBase(process.cwd(), p);
  if (!want) raise(`This repo has no origin/${p.project.branch}. Run git fetch first.`);
  const machine = needMachine({
    account: p.account.name,
    others: p.others.map((a) => ({ account: a.name, maxMs: 0 })),
    project: { key: p.key, name: p.project.name },
    dir: process.cwd(),
    base: false,
    builds: true,
    maxMs: 0,
    command: "heatpipe base build",
    say: (line) => say(`heatpipe: ${line}`),
  });
  try {
    const link = await machine.first();
    say(`heatpipe: ${aboutBase(p, want)}`);
    const start = performance.now();
    const info = await buildBaseOn(link, p, want, { log: (line) => say(`  ${line}`) });
    say(`heatpipe: ${readyBase(info, performance.now() - start)}`);
    return 0;
  } finally {
    machine.close();
  }
}
