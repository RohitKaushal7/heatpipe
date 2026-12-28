import { type GitCtx, gitList } from "./git.ts";
import type { ToolVersions } from "./protocol.ts";

/** Says whether two trees ask for the same packages: a hash of the files that decide it, the same on both sides. The tools count
 * too: packages may hold parts that were built for one version of Node or Python. */
export async function depsKey(ctx: GitCtx, tree: string, globs: string[], tools: ToolVersions): Promise<string> {
  const wanted = globs.map((g) => new Bun.Glob(g));
  const hash = new Bun.CryptoHasher("sha256");
  for (const line of await gitList(ctx, ["ls-tree", "-r", "-z", tree])) {
    const file = line.slice(line.indexOf("\t") + 1);
    if (wanted.some((g) => g.match(file))) hash.update(`${line}\0`);
  }
  for (const [tool, version] of Object.entries(tools).sort(([a], [b]) => (a < b ? -1 : 1)))
    hash.update(`${tool}@${version}\0`);
  return hash.digest("hex").slice(0, 16);
}
