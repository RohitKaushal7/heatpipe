import { type GitCtx, git, gitBytes, gitList } from "../shared/git.ts";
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
  await refuseLarge(s, have, o.maxBytes ?? MAX_SEND);
  return packCommit(s.ctx, s.commit, { cutAt: s.mergeBase ?? s.head, have });
}

/** Adds up what the machine lacks from the sizes git already knows, compressed as they'd be sent. Packing first would take all
 * of it into memory. */
async function refuseLarge(s: Snapshot, have: Have, max: number): Promise<void> {
  if (max === Number.POSITIVE_INFINITY || have.commits.includes(s.commit)) return;
  const held = await known(s.ctx, have.commits);
  let files = await sizes(s, held.slice(0, 1));
  if (sum(files) > max && held.length > 1) files = await sizes(s, held);
  if (sum(files) > max) throw new LargePackError(sum(files), files);
}
const sum = (files: { bytes: number }[]) => files.reduce((n, f) => n + f.bytes, 0);

/** The snapshot's files whose contents aren't in any of these commits. */
async function sizes(s: Snapshot, commits: string[]): Promise<{ path: string; bytes: number }[]> {
  const lines = async (...ask: string[]) => gitList(s.ctx, ask);
  const files = new Map<string, string>(); // content's id -> a path that has it
  if (commits.length === 1) {
    const [from] = commits; // the usual case, and quick: only what differs
    const changes = await lines("diff-tree", "-r", "-z", "--raw", "--no-renames", from!, s.commit);
    for (let i = 0; i + 1 < changes.length; i += 2) files.set(changes[i]!.split(" ")[3]!, changes[i + 1]!);
  } else {
    const list = async (c: string) =>
      (await lines("ls-tree", "-r", "-z", c)).map((l) => [l.split(/\s/)[2]!, l.slice(l.indexOf("\t") + 1)] as const);
    for (const [id, file] of await list(s.commit)) files.set(id, file);
    for (const c of commits) for (const [id] of await list(c)) files.delete(id);
  }
  files.delete("0".repeat(40)); // (a file that went away)
  if (files.size === 0) return [];
  const asked = `${[...files.keys()].join("\n")}\n`;
  const known = await git(s.ctx, ["cat-file", "--batch-check=%(objectname) %(objectsize:disk)"], asked);
  return known.split("\n").map((l) => ({ path: files.get(l.split(" ")[0]!)!, bytes: Number(l.split(" ")[1]) }));
}
