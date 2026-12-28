import path from "node:path";

export const HOME = "/var/lib/heatpipe";

/** A project's own folder on the machine. */
export type ProjectDirs = { key: string; name: string; dir: string };

export function projectDirs(key: string, name: string): ProjectDirs {
  if (!/^[\w.-]+$/.test(key) || key.startsWith(".")) throw new Error(`"${key}" can't be a project key`);
  if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) throw new Error(`"${name}" can't be a project name`);
  return { key, name, dir: path.join(HOME, "projects", key) };
}
