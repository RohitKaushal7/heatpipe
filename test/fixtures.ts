import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** Everything the tests make is in one folder, removed when they end. (An afterAll here would only run for the first file.) */
const all = mkdtempSync(path.join(realpathSync(tmpdir()), "heatpipe-test-"));
process.on("exit", () => rmSync(all, { recursive: true, force: true }));

/** A folder of its own, with these files. */
export async function tempDir(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(all, "t-"));
  await write(dir, files);
  return dir;
}

export async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), text);
  }
}

/** Plain git, as a user would type it, with none of this machine's own git settings. */
export function sh(cwd: string, ...cmd: string[]): string {
  const r = Bun.spawnSync(cmd, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trimEnd();
}

/** A git repo on `main` with one commit of these files. */
export async function tempRepo(files: Record<string, string>): Promise<string> {
  const dir = await tempDir(files);
  sh(dir, "git", "init", "-q", "-b", "main");
  sh(dir, "git", "add", "-A", "-f");
  sh(dir, "git", "commit", "-q", "--allow-empty", "-m", "one");
  return dir;
}

export const executable = (file: string) => chmod(file, 0o755);
