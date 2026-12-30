import { readFile } from "node:fs/promises";
import path from "node:path";

/** Where on the laptop a command was started, so that a person can tell it from the same one elsewhere. */
export type Where = {
  /** The project's own folder: of several checkouts, this one's. */
  root: string;
  /** From there. "" is the root itself. */
  folder: string;
  /** The one that was checked out at that moment. Null without git, or without a branch. */
  branch: string | null;
};

/** Read from git's own file, as asking git would make every command start later. */
async function branchOf(root: string): Promise<string | null> {
  const read = (file: string) => readFile(file, "utf8").catch(() => "");
  const git = path.join(root, ".git");
  // (in a worktree it is a file that says where the folder is)
  const elsewhere = (await read(git)).match(/^gitdir: (.+)/)?.[1];
  const head = await read(path.join(elsewhere ? path.resolve(root, elsewhere) : git, "HEAD"));
  const branch = head.match(/^ref: refs\/heads\/(.+)/)?.[1] ?? null;
  return branch === ".invalid" ? null : branch; // (what git writes there when it keeps its refs in a table)
}
export async function whereIn(root: string, cwd: string): Promise<Where> {
  return { root, folder: path.relative(root, cwd), branch: await branchOf(root) };
}
