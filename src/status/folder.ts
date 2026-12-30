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

/** How wide a column for the folders of these has to be, beside commands that have most of the room. 0: there is none to show. */
export function folderWidth(runs: { folder?: string | null }[], room: number): number {
  const most = Math.min(24, Math.floor(room * 0.35));
  if (most < 6) return 0;
  return Math.max(0, ...runs.map((r) => (r.folder ? widthOf(lastOf(clean(r.folder), most)) : 0)));
}
/** Its folder in that column. Nothing for one at the project's root. */
export function drawFolder(
  s: Sheet,
  folder: string | null | undefined,
  o: { x: number; y: number; width: number; dim: string },
): void {
  if (folder && o.width > 0) s.text(lastOf(clean(folder), o.width), o.x, o.y, o.dim);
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
