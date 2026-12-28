import { type GitCtx, git, gitBytes } from "../shared/git.ts";
import type { Snapshot } from "./snapshot.ts";

/** What a machine says it holds: commits with everything under them, and where its history is cut off. */
export type Have = { commits: string[]; shallow: string[] };
export type Pack = {
  /** Empty when the machine lacks nothing. */
  bytes: Uint8Array;
  /** Commits whose parents aren't in the pack. */
  shallow: string[];
};

/** 50 MB: minutes on a slow uplink, so it should be meant. */
export const MAX_SEND = 50_000_000;

const size = (n: number) =>
  n >= 1e9 ? `${Number((n / 1e9).toFixed(1))} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.ceil(n / 1e3)} KB`;

export class LargePackError extends Error {
  readonly largest: { path: string; bytes: number }[];
  constructor(
    readonly bytes: number,
    files: { path: string; bytes: number }[],
  ) {
    const largest = files.toSorted((a, b) => b.bytes - a.bytes).slice(0, 5);
    super(
      `This would send ${size(bytes)} from your laptop. The largest: ${largest.map((f) => `${f.path} (${size(f.bytes)})`).join(", ")}.\n` +
        `Leave files out with "exclude" in the project's config, or send them this once with --allow-large.`,
    );
    this.largest = largest;
  }
}

/** Those of these commits that this repo knows. A machine may hold a newer main than the laptop has fetched. */
async function known(ctx: GitCtx, commits: string[]): Promise<string[]> {
  if (commits.length === 0) return [];
  const lines = (
    await git(ctx, ["cat-file", "--batch-check=%(objecttype) %(objectname)"], `${commits.join("\n")}\n`)
  ).split("\n");
  return lines.filter((l) => l.startsWith("commit ")).map((l) => l.slice("commit ".length));
}

/** A pack of `commit` and everything under it that the machine lacks, with history cut at `cutAt`.
 *
 * The cuts matter both ways: without them git takes a commit the machine holds to mean all of its history too, and packs
 * changes against files the machine never had. */
export async function packCommit(ctx: GitCtx, commit: string, o: { cutAt: string | null; have: Have }): Promise<Pack> {
  if (o.have.commits.includes(commit)) return { bytes: new Uint8Array(), shallow: [] };
  const [commits, shallow] = await Promise.all([known(ctx, o.have.commits), known(ctx, o.have.shallow)]);
  const cuts = new Set([...(o.cutAt ? [o.cutAt] : []), ...shallow]);
  const ask = [...[...cuts].map((c) => `--shallow ${c}`), commit, ...commits.map((c) => `^${c}`)];
  const bytes = await gitBytes(
    ctx,
    ["pack-objects", "--revs", "--shallow", "--thin", "--delta-base-offset", "--stdout", "-q"],
    `${ask.join("\n")}\n`,
  );
  return { bytes, shallow: o.cutAt ? [o.cutAt] : [] };
}

export async function makePack(s: Snapshot, have: Have, o: { maxBytes?: number } = {}): Promise<Pack> {
  const pack = await packCommit(s.ctx, s.commit, { cutAt: s.mergeBase ?? s.head, have });
  if (pack.bytes.length > (o.maxBytes ?? MAX_SEND)) throw new LargePackError(pack.bytes.length, await sizes(s, have));
  return pack;
}

/** The snapshot's files that the machine's newest copy doesn't have as they are, with their sizes. */
async function sizes(s: Snapshot, have: Have): Promise<{ path: string; bytes: number }[]> {
  const list = async (tree: string) =>
    (await git(s.ctx, ["ls-tree", "-r", "-l", "-z", tree]))
      .split("\0")
      .filter(Boolean)
      .map((l) => ({ blob: l.split(/\s+/)[2]!, bytes: Number(l.split(/\s+/)[3]), path: l.slice(l.indexOf("\t") + 1) }));
  const [from] = await known(s.ctx, have.commits);
  const held = new Set(from ? (await list(from)).map((f) => f.blob) : []);
  return (await list(s.tree)).filter((f) => !held.has(f.blob)).map(({ path, bytes }) => ({ path, bytes }));
}
