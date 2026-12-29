import path from "node:path";

export const HOME = "/var/lib/heatpipe";
export const PROJECTS = path.join(HOME, "projects");

/** There if this is a container that heatpipe made on a machine of somebody's own. */
const BOX = "/etc/heatpipe/box";
export const isBox = (): Promise<boolean> => Bun.file(BOX).exists();

/** A project's own folder on the machine. */
export type ProjectDirs = { key: string; name: string; dir: string };

export function projectDirs(key: string, name: string): ProjectDirs {
  if (!/^[\w.-]+$/.test(key) || key.startsWith(".")) throw new Error(`"${key}" can't be a project key`);
  if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) throw new Error(`"${name}" can't be a project name`);
  return { key, name, dir: path.join(HOME, "projects", key) };
}
