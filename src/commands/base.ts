import { needMachine } from "../laptop/ask.ts";
import { requestBase } from "../laptop/base.ts";
import { resolveProject } from "../laptop/config.ts";
import { configDir } from "../laptop/places.ts";
import { git } from "../shared/git.ts";
import { run } from "../shared/proc.ts";
import { raise, say } from "./common.ts";

/** GitHub's short-lived link to a commit's files. With it the machine needs no login, and the laptop sends nothing. */
async function archiveLink(origin: string | null, commit: string): Promise<string | undefined> {
  if (!origin?.startsWith("github.com/")) return undefined;
  const token = await run(["gh", "auth", "token"], { allowFail: true }).catch(() => null);
  if (token?.code !== 0) return undefined;
  const r = await fetch(`https://api.github.com/repos/${origin.slice("github.com/".length)}/tarball/${commit}`, {
    redirect: "manual",
    headers: { Authorization: `Bearer ${Buffer.from(token.stdout).toString().trim()}` },
  }).catch(() => null);
  return r?.headers.get("location") ?? undefined;
}

export async function buildBase(args: string[]): Promise<number> {
  if (args.length > 0 && args[0] !== "--host") raise(`${args[0]} isn't an option of heatpipe base build`);
  const p = await resolveProject(process.cwd(), configDir());
  if (!p.project.base) raise(`${p.project.name} has no [base] in its config, so there is nothing to build.`);
  const common = await run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const gitDir = Buffer.from(common.stdout).toString().trim();
  const ref = `refs/remotes/origin/${p.project.branch}`;
  const commit = await git({ gitDir }, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]).catch(() =>
    raise(`This repo has no ${ref}. Run git fetch first.`),
  );
  const machine = needMachine({
    account: p.account.name,
    host: args[1],
    project: { key: p.key, name: p.project.name },
    dir: process.cwd(),
    maxMs: 0,
    command: "heatpipe base build",
    say: (line) => say(`heatpipe: ${line}`),
  });
  try {
    const [c, url] = await Promise.all([machine.first(), archiveLink(p.origin, commit)]);
    const start = performance.now();
    say(`heatpipe: building a base of ${p.project.branch} at ${commit.slice(0, 9)}`);
    const info = await requestBase(c, { gitDir, commit, spec: p.project.base!, url }, (line) => say(`  ${line}`));
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    say(`heatpipe: base ${info.id} is ready, ${Math.ceil(info.bytes / 1e6)} MB, in ${seconds} s`);
    return 0;
  } finally {
    machine.close();
  }
}
