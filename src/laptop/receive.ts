import { chmod, lstat, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Returned } from "./run.ts";

/** Writes what a machine sends back, but only at or under the paths that were asked for, and never through a link. Others can
 * log in to a rented machine; it doesn't get to choose what is written on the laptop. */
export function receiver(asked: string[]): (f: Pick<Returned, "path" | "kind" | "mode" | "bytes">) => Promise<void> {
  return async (f) => {
    const top = asked.find((a) => f.path === a || f.path.startsWith(`${a}/`));
    if (!top || path.normalize(f.path) !== f.path)
      throw new Error(`the machine sent ${f.path}, which you didn't ask for`);
    const between = path.relative(top, path.dirname(f.path));
    if (f.path !== top) {
      let at = top;
      for (const part of ["", ...between.split("/").filter(Boolean)]) {
        at = path.join(at, part);
        const s = await lstat(at).catch(() => null);
        if (s?.isSymbolicLink()) throw new Error(`the machine sent ${f.path}, but ${at} is a link`);
        if (s && !s.isDirectory()) await rm(at);
        if (!s?.isDirectory()) await mkdir(at, { recursive: true });
      }
    } else await mkdir(path.dirname(f.path), { recursive: true });
    const there = await lstat(f.path).catch(() => null);
    if (there?.isDirectory()) throw new Error(`the machine sent a file for ${f.path}, but there is a folder`);
    if (there) await rm(f.path);
    if (f.kind === "link") await symlink(Buffer.from(f.bytes).toString(), f.path);
    else {
      await writeFile(f.path, f.bytes, { flag: "wx" });
      await chmod(f.path, f.mode & 0o777);
    }
  };
}
