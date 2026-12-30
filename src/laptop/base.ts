import path from "node:path";
import { baseId } from "../shared/base-id.ts";
import { depsKey } from "../shared/deps.ts";
import { type GitCtx, git, gitBytes, gitList, gitMaybe } from "../shared/git.ts";
import { run } from "../shared/proc.ts";
import type { BaseInfo, BaseSpec, Setup, ToolVersions } from "../shared/protocol.ts";
import type { Resolved, ToolsConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { LinkLostError, type ProjectLink } from "./link.ts";
import { packCommit } from "./pack.ts";
import { stateRoot } from "./places.ts";
import { NO_GIT_ENV } from "./snapshot.ts";
import { statedVersions, wantedTools } from "./versions.ts";

/** What a tree of a project needs on the machine. */
export type Needs = { tools: ToolVersions; setup: Setup | null };
export async function needsOf(ctx: GitCtx, tree: string, config: ToolsConfig | null): Promise<Needs> {
  const tools = wantedTools(config, await statedVersions(ctx, tree));
  const { apt = [], script = null } = config ?? {};
  if (apt.length === 0 && !script) return { tools, setup: null };
  const key = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([apt.toSorted(), script]))
    .digest("hex")
    .slice(0, 12);
  return { tools, setup: { key, apt, script } };
}

/** The name of the base that a machine would make of this. */
export async function wantedBase(
  gitDir: string,
  commit: string,
  spec: BaseSpec,
  needs: Needs = { tools: {}, setup: null },
): Promise<string> {
  const ctx: GitCtx = { gitDir };
  const tree = await git(ctx, ["rev-parse", `${commit}^{tree}`]);
  return baseId(commit, tree, await depsKey(ctx, tree, spec.deps, needs.tools), spec, needs.setup);
}

/** A kept folder is mounted over whatever is there. So none may lie over, or around, a file that is sent: the command would run
 * on something else than what is on the laptop, and nobody would know. */
export async function refuseHidden(
  ctx: GitCtx,
  tree: string,
  spec: BaseSpec | null,
  p: { name: string; root: string },
): Promise<void> {
  const inside = (spec?.kept ?? []).flatMap((kept) => {
    if (kept.startsWith("~/")) return [];
    for (const home of [`/w/${p.name}`, p.root]) {
      const rel = path.relative(home, path.resolve(home, kept));
      if (!rel.startsWith("..")) return [{ kept, rel }];
    }
    return [];
  });
  for (const { kept, rel } of inside) {
    const [file] = await gitList(ctx, ["ls-tree", "-r", "-z", "--name-only", tree, ...(rel ? ["--", rel] : [])]);
    if (file)
      throw new Error(
        `kept = "${kept}" would hide ${file}, which is part of the project, so the command wouldn't see it. Use a folder that only contains a cache.`,
      );
  }
}

export type MainBase = { gitDir: string; commit: string; id: string; spec: BaseSpec } & Needs;
/** The base that this folder's project should have: of origin's main branch, as last fetched. Null if the project has no
 * [base] in its configuration, or was never fetched. */
export async function mainBase(dir: string, p: Resolved): Promise<MainBase | null> {
  const spec = p.project.base;
  if (!spec) return null;
  const common = ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"];
  const r = await run(common, { cwd: dir, allowFail: true, env: NO_GIT_ENV });
  if (r.code !== 0) return null;
  const gitDir = Buffer.from(r.stdout).toString().trim();
  const ref = `refs/remotes/origin/${p.project.branch}^{commit}`;
  const commit = await gitMaybe({ gitDir }, ["rev-parse", "-q", "--verify", ref]);
  if (!commit) return null;
  const needs = await needsOf({ gitDir }, `${commit}^{tree}`, p.project.tools);
  return { gitDir, commit, id: await wantedBase(gitDir, commit, spec, needs), spec, ...needs };
}

/** The base that the project lacks, unless it was tried a short while ago and can't be built. */
export async function missingBase(dir: string, p: Resolved): Promise<MainBase | null> {
  const want = await mainBase(dir, p);
  return want && !openDb(stateRoot()).isBroken(p.key, want.id) ? want : null;
}

/** Builds it. That it can't be is remembered, so that it isn't tried again by every run. `isTrial`: not if this machine may be to blame. */
export async function buildBaseOn(
  link: ProjectLink,
  p: Resolved,
  want: MainBase,
  o: { quiet?: boolean; isTrial?: boolean; log(line: string): void },
): Promise<BaseInfo> {
  const db = openDb(stateRoot());
  try {
    const url = await archiveLink(p.origin, want.commit);
    const info = await requestBase(link, { ...want, url, quiet: o.quiet }, o.log);
    db.baseWorked(p.key);
    return info;
  } catch (e) {
    if (!(e instanceof LinkLostError) && !o.isTrial) db.baseBroke(p.key, want.id, (e as Error).message); // (that says nothing about it)
    throw e;
  }
}

export const aboutBase = (p: Resolved, want: MainBase) =>
  `preparing packages and caches for ${p.project.branch} at ${want.commit.slice(0, 9)}`;
export const readyBase = (info: BaseInfo, ms: number) =>
  `packages and caches are ready (base ${info.id}, ${Math.ceil(info.bytes / 1e6)} MB), after ${(ms / 1000).toFixed(1)} s`;

/** GitHub's short-lived link to a commit's files. With it the machine needs no login, and the laptop sends nothing. */
export async function archiveLink(origin: string | null, commit: string): Promise<string | undefined> {
  if (!origin?.startsWith("github.com/")) return undefined;
  const token = await run(["gh", "auth", "token"], { allowFail: true }).catch(() => null);
  if (token?.code !== 0) return undefined;
  const r = await fetch(`https://api.github.com/repos/${origin.slice("github.com/".length)}/tarball/${commit}`, {
    redirect: "manual",
    headers: { Authorization: `Bearer ${Buffer.from(token.stdout).toString().trim()}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  return r?.headers.get("location") ?? undefined;
}

/** Has the machine build a base of this commit. From `url` if it can, since that costs the laptop's uplink nothing. */
export async function requestBase(
  c: ProjectLink,
  want: { gitDir: string; commit: string; spec: BaseSpec; url?: string; quiet?: boolean } & Partial<Needs>,
  log: (line: string) => void,
): Promise<BaseInfo> {
  const ctx: GitCtx = { gitDir: want.gitDir };
  const { commit, spec, quiet, tools = {}, setup = null } = want;
  const tree = await git(ctx, ["rev-parse", `${commit}^{tree}`]);
  const req = { commit, tree, spec, quiet, tools, setup };
  const answer = async (): Promise<BaseInfo | string> => {
    for (;;) {
      const next = await c.frames.next();
      if (next.done) throw new LinkLostError("the machine disappeared while the base was being built");
      const { msg } = next.value;
      if (msg.t === "log") log(msg.line);
      else if (msg.t === "base") return msg.info;
      else if (msg.t === "error" && msg.code === "archive") return msg.message;
      else if (msg.t === "error" && msg.code === "closing")
        throw new LinkLostError(msg.message); // (it was about to go)
      else if (msg.t === "error") throw new Error(msg.message);
    }
  };

  if (want.url && !c.hello.have.commits.includes(commit)) {
    const alone = await gitBytes(ctx, ["pack-objects", "--stdout", "-q"], `${commit}\n`);
    await c.wire.send({ t: "buildBase", req: { ...req, source: { kind: "archive", url: want.url } } }, alone);
    const got = await answer();
    if (typeof got !== "string") return got;
    log(`${got}; sending it from your laptop`);
  }
  const pack = await packCommit(ctx, commit, { cutAt: commit, have: c.hello.have });
  if (pack.bytes.length > 0) log(`sending ${Math.ceil(pack.bytes.length / 1e6)} MB`);
  await c.wire.send({ t: "buildBase", req: { ...req, source: { kind: "pack" } } }, pack.bytes);
  const got = await answer();
  if (typeof got === "string") throw new Error(got);
  return got;
}
