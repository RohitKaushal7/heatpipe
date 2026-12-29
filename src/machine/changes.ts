import { lstat } from "node:fs/promises";
import path from "node:path";
import { gitList } from "../shared/git.ts";
import type { Changes } from "../shared/protocol.ts";
import { looksSecret } from "../shared/secrets.ts";
import { startsSomething } from "../shared/starts.ts";
import { changedIn, type Layer } from "./layer.ts";

export type Looked = Changes & {
  /** What is to come back, by the laptop's paths. */
  files: string[];
  bytes: number;
  largest: { path: string; size: number };
};
const bare = (f: string) => path.normalize(f).replace(/\/+$/, "");
const isIn = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);

/** What a command made, changed and deleted in a folder that was sent. `laptop`: its path there. `brings`: files git ignores and
 * the project wants back. `skip`: packages and caches. `asked`: the laptop's paths that were named for the command, so they come
 * in any case. */
export async function changesOf(
  layer: Layer,
  laptop: string,
  o: { brings: string[]; skip(file: string): boolean; asked: string[] },
): Promise<Looked> {
  const { ctx } = layer;
  const brings = o.brings.map(bare);
  const own = ["ls-files", "-o", "-z"];
  const [changed, made, ignored, brought] = await Promise.all([
    changedIn(layer),
    gitList(ctx, [...own, "--exclude-standard"]),
    gitList(ctx, [...own, "-i", "--exclude-standard", "--directory"]),
    brings.length > 0 ? gitList(ctx, [...own, "--", ...brings]) : [],
  ]);
  const found: Looked = { files: [], bytes: 0, largest: { path: "", size: -1 }, deleted: [], left: [] };
  const isAsked = (at: string) => o.asked.some((a) => isIn(at, a));
  const isWanted = (file: string) => brings.some((b) => isIn(bare(file), b));
  const isKnown = new Set(changed);
  for (const file of new Set([...changed, ...made, ...brought].sort())) {
    if (file.endsWith("/") || o.skip(file)) continue; // (a git repo of its own, or an install's)
    const at = path.join(laptop, file);
    const s = await lstat(path.join(layer.root, file)).catch(() => null);
    if (!s) found.deleted.push(at);
    else if (isAsked(at)) continue;
    else if (startsSomething(file) && !isWanted(file)) found.left.push({ path: at, why: "starts something" });
    else if (looksSecret(file) && !isKnown.has(file) && !isWanted(file)) found.left.push({ path: at, why: "secret" });
    else {
      found.files.push(at);
      found.bytes += s.size;
      if (s.size > found.largest.size) found.largest = { path: at, size: s.size };
    }
  }
  for (const name of ignored) {
    const dir = bare(name);
    if (o.skip(dir)) continue;
    // A folder stands for all that is in it, but not if some of that comes back.
    const isPart = [...o.asked, ...brings.map((b) => path.join(laptop, b))].some((a) =>
      isIn(a, path.join(laptop, dir)),
    );
    const files =
      name.endsWith("/") && isPart ? await gitList(ctx, [...own, "-i", "--exclude-standard", "--", dir]) : [name];
    for (const file of files) {
      const at = path.join(laptop, file);
      if (!o.skip(bare(file)) && !isWanted(file) && !isAsked(bare(at))) found.left.push({ path: at, why: "ignored" });
    }
  }
  return found;
}
