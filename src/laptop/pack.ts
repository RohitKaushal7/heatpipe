import { type GitCtx, git, gitBytes, gitList } from "../shared/git.ts";
import type { Snapshot } from "./snapshot.ts";

/** What a machine says it holds: commits with everything under them, and where its history is cut off. */
export type Have = { commits: string[]; shallow: string[] };
export type Pack = {
  /** Empty when the machine lacks nothing. */
  bytes: Uint8Array;
  /** Where the commit's history is cut off: these commits' parents aren't in the pack. */
  shallow: string[];
  /** Commits at which the machine's history was cut off, and with this pack no longer is. */
  whole: string[];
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
      `This would upload ${size(bytes)} from your laptop. The largest files: ${largest.map((f) => `${f.path} (${size(f.bytes)})`).join(", ")}.\n` +
        `To leave files out, list them under exclude in the project's configuration. To send them this once, add --allow-large.`,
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

/** The commits from `cutAt` up to this one, and where they leave what came before. A branch that merged main in leaves it at
 * several places. */
async function between(ctx: GitCtx, commit: string, cutAt: string): Promise<{ own: Set<string>; edges: string[] }> {
  const lines = (await git(ctx, ["rev-list", "--boundary", commit, `^${cutAt}`])).split("\n").filter(Boolean);
  const edges = lines.filter((l) => l.startsWith("-")).map((l) => l.slice(1));
  return { own: new Set(lines.filter((l) => !l.startsWith("-"))), edges: edges.length > 0 ? edges : [cutAt] };
}

/** A pack of `commit` and everything under it that the machine lacks, with history cut where it leaves `cutAt` and what is
 * before that.
 *
 * The cuts matter both ways: without them git takes a commit the machine holds to mean all of its history too, and packs
 * changes against files the machine never had. */
export async function packCommit(ctx: GitCtx, commit: string, o: { cutAt: string | null; have: Have }): Promise<Pack> {
  const { cutAt, have } = o;
  const held = have.commits.includes(commit);
  if (held && have.shallow.every((c) => c === cutAt))
    return { bytes: new Uint8Array(), shallow: cutAt ? [cutAt] : [], whole: [] };
  const [commits, shallow, { own, edges }] = await Promise.all([
    known(ctx, have.commits),
    known(ctx, have.shallow),
    cutAt ? between(ctx, commit, cutAt) : { own: new Set<string>(), edges: [] },
  ]);
  // Cut in the middle of what is to be there: it came from before origin's main branch was known here.
  const whole = shallow.filter((c) => own.has(c));
  if (held && whole.length === 0) return { bytes: new Uint8Array(), shallow: edges, whole };
  const cuts = new Set([...edges, ...shallow.filter((c) => !own.has(c))]);
  // To git, a commit that is held has all of its history there, which isn't so then. One that is itself a cut has none to have.
  const has = whole.length === 0 ? commits : commits.filter((c) => cuts.has(c));
  const ask = [...[...cuts].map((c) => `--shallow ${c}`), commit, ...has.map((c) => `^${c}`)];
  const bytes = await gitBytes(
    ctx,
    ["pack-objects", "--revs", "--shallow", "--thin", "--delta-base-offset", "--stdout", "-q"],
    `${ask.join("\n")}\n`,
  );
  return { bytes, shallow: edges, whole };
}

export async function makePack(
  s: Snapshot,
  have: Have,
  /** `maxAlso`: for the files that git ignores and that were asked for. */
  o: { maxBytes?: number; maxAlso?: number } = {},
): Promise<Pack> {
  await refuseLarge(s, have, o.maxBytes ?? MAX_SEND, o.maxAlso ?? Number.POSITIVE_INFINITY);
  return packCommit(s.ctx, s.commit, { cutAt: s.mergeBase ?? s.head, have });
}

/** Adds up what the machine lacks from the sizes git already knows, compressed as they'd be sent. Packing first would take all
 * of it into memory. */
async function refuseLarge(s: Snapshot, have: Have, max: number, maxAlso: number): Promise<void> {
  const isFree = max === Number.POSITIVE_INFINITY && (s.also.length === 0 || maxAlso === Number.POSITIVE_INFINITY);
  if (isFree || have.commits.includes(s.commit)) return;
  const also = new Set(s.also);
  const tooMuch = (files: { path: string; bytes: number }[]) => {
    const asked = files.filter((f) => also.has(f.path));
    return sum(files) > max ? files : sum(asked) > maxAlso ? asked : null;
  };
  const held = await known(s.ctx, have.commits);
  let files = tooMuch(await sizes(s, held.slice(0, 1)));
  if (files && held.length > 1) files = tooMuch(await sizes(s, held));
  if (files) throw new LargePackError(sum(files), files);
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
