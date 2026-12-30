import path from "node:path";
import { tilde } from "../commands/common.ts";
import type { RunRow } from "../laptop/db.ts";
import { clean, cut, type Sheet, widthOf } from "./sheet.ts";

// Which folder a command runs in, as the screens say it: the same command in two folders is two commands.

export type From = Pick<RunRow, "root" | "folder" | "branch">;

/** At most this wide, with its last parts, as those tell it from others: "…/src/videos". */
function lastOf(folder: string, width: number): string {
  if (widthOf(folder) <= width) return folder;
  const parts = folder.split("/");
  for (let i = 1; i < parts.length; i++) {
    const rest = `…/${parts.slice(i).join("/")}`;
    if (widthOf(rest) <= width) return rest;
  }
  return cut(parts.length > 1 ? `…${parts.at(-1)}` : folder, width);
}

/** The folder before its command, if it isn't the project's root. `need`: how wide the command is, which has most of the room if there
 * isn't enough for both. Gives how much of the room it took. */
export function drawFolder(
  s: Sheet,
  folder: string | null | undefined,
  o: { x: number; y: number; room: number; need: number; dim: string },
): number {
  if (!folder) return 0;
  const most = Math.max(o.room - 2 - o.need, Math.min(24, Math.floor(o.room * 0.45)));
  if (most < 6) return 0;
  const text = lastOf(clean(folder), most);
  s.text(text, o.x, o.y, o.dim);
  return widthOf(text) + 2;
}

/** All of the path, as a person would write it, or null if it isn't known. */
export const pathOf = (r: From): string | null => (r.root ? clean(tilde(path.join(r.root, r.folder ?? ""))) : null);
/** What tells a checkout from others of its project. */
export const checkoutOf = (r: From): string => clean(r.branch ?? path.basename(r.root ?? ""));
/** The projects of which several checkouts are among these. */
export function inSeveral(runs: (From & { project: string })[]): Set<string> {
  const roots = Map.groupBy(
    runs.filter((r) => r.root),
    (r) => r.project,
  );
  return new Set([...roots].filter(([, its]) => new Set(its.map((r) => r.root)).size > 1).map(([project]) => project));
}
