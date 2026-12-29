import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";

/** A folder of its own, with these files. */
export async function tempDir(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(process.env.HEATPIPE_TEST_DIR!, "t-"));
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

/** A clock that only moves when it is told to, or slept on. */
export function movedClock(start = Date.parse("2027-01-15T12:00:00Z")) {
  let now = start;
  let awake = 0;
  return {
    now: () => now,
    steady: () => awake,
    async sleep(ms: number) {
      now += ms;
      awake += ms;
      await Bun.sleep(0);
    },
    pass(ms: number) {
      now += ms;
      awake += ms;
    },
    /** The laptop sleeps for this long. */
    asleep(ms: number) {
      now += ms;
    },
  };
}

/** Programs that stand in for the system's, first in PATH. */
export async function standIns(scripts: Record<string, string>) {
  const dir = await tempDir();
  for (const [name, text] of Object.entries(scripts)) {
    await writeFile(path.join(dir, name), `#!/bin/sh\n${text}\n`);
    await chmod(path.join(dir, name), 0o755);
  }
  return dir;
}
