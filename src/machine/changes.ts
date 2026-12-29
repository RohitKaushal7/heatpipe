import { lstat } from "node:fs/promises";
import path from "node:path";
import { gitList } from "../shared/git.ts";
import type { Changes } from "../shared/protocol.ts";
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
 * the project wants back. `skip`: packages and caches. `asked`: named for the command, so it comes in any case. */
export async function changesOf(
  layer: Layer,
  laptop: string,
  o: { brings: string[]; skip(file: string): boolean; asked(file: string): boolean },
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
  const isWanted = (file: string) => brings.some((b) => isIn(bare(file), b));
  for (const file of new Set([...changed, ...made, ...brought].sort())) {
    if (file.endsWith("/") || o.skip(file)) continue; // (a git repo of its own, or an install's)
    const at = path.join(laptop, file);
    const s = await lstat(path.join(layer.root, file)).catch(() => null);
    if (!s) found.deleted.push(at);
    else if (o.asked(at)) continue;
    else if (startsSomething(file) && !isWanted(file)) found.left.push({ path: at, why: "starts something" });
    else {
      found.files.push(at);
      found.bytes += s.size;
      if (s.size > found.largest.size) found.largest = { path: at, size: s.size };
    }
  }
  for (const file of ignored) {
    const at = path.join(laptop, file);
    if (!o.skip(bare(file)) && !isWanted(file) && !o.asked(bare(at))) found.left.push({ path: at, why: "ignored" });
  }
  return found;
}
