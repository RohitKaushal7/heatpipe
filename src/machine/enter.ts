import { chmod, chown, mkdir, rename, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import type { Size } from "../shared/protocol.ts";
import script from "./enter.sh" with { type: "text" };
import mise from "./mise.sh" with { type: "text" };

/** The user commands run as; machine/setup.sh makes it. */
export const HP = 7700;
const STAND_INS = "/usr/local/lib/heatpipe/stand-ins";
export const PATH = `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${STAND_INS}`;
/** Without what projects' scripts and tools put on the machine: for what runs as root. */
const SYSTEM = "/usr/sbin:/usr/bin:/sbin:/bin";

export type Enter = {
  /** The folder the command works in, seen by it at /w/<name>. */
  root: string;
  name: string;
  cwd: string;
  /** This run's own folder on the machine: its /tmp and what it writes in its home. */
  scratch: string;
  /** Mounted in this order, after the root and the kept folders. */
  mounts: [from: string, to: string][];
  kept?: [from: string, to: string][];
  env: Record<string, string>;
  argv: string[];
  cpus?: number;
  /** Runs only when nothing else wants the CPUs or the disk. */
  quiet?: boolean;
  /** With a terminal of this size. */
  tty?: Size | null;
  /** Starts here instead: the laptop's own path of the folder. */
  at?: string;
  /** Where the kernel counts what it uses. */
  cgroup?: string | null;
};
/** Written at every start of the runner, so that they are this version's. Last in PATH: one the project brought itself counts. */
export async function writeStandIns(): Promise<void> {
  await mkdir(STAND_INS, { recursive: true, mode: 0o755 });
  const part = path.join(STAND_INS, ".mise");
  await writeFile(part, mise);
  await chmod(part, 0o755);
  await rename(part, path.join(STAND_INS, "mise"));
}

/** Put before a program. */
export const QUIET = ["chrt", "--idle", "0", "ionice", "-c", "3"];

export async function makeScratch(dir: string): Promise<void> {
  const own = ["tmp", "var-tmp", "home"];
  for (const d of ["empty", ...own, ...own.map((o) => `${o}-work`)])
    await mkdir(path.join(dir, d), { recursive: true });
  await chmod(path.join(dir, "tmp"), 0o1777);
  await chmod(path.join(dir, "var-tmp"), 0o1777);
  await chown(path.join(dir, "home"), HP, HP);
}

/** To be started `detached`: in a session of its own, a signal can reach all of it as Ctrl-C does in a terminal. */
export function enterCommand(e: Enter): { cmd: string[]; env: Record<string, string> } {
  const { kept = [] } = e;
  const cores = availableParallelism();
  const from = e.cpus && e.cpus < cores ? Math.floor(Math.random() * (cores - e.cpus + 1)) : 0;
  const pin = e.cpus && e.cpus < cores ? ["taskset", "-c", `${from}-${from + e.cpus - 1}`] : [];
  // Killed when the runner dies, however it dies, and everything inside with it. Otherwise a runner that ran out of memory
  // would leave a command running for good.
  const tied = ["setpriv", "--pdeathsig", "KILL"];
  // Ctrl-C is for the command alone (enter.sh turns it back on): unshare would end by it too, and hide the command's exit code.
  // It also joins the run's cgroup, before anything of the run exists, so that all of it is counted.
  const join = '[ -z "$HP_CGROUP" ] || echo 0 2>/dev/null > "$HP_CGROUP/cgroup.procs"; unset HP_CGROUP';
  const deaf = ["sh", "-c", `trap "" INT TERM; ${join}; exec "$@"`, "sh"];
  // The runner is the last thing the kernel should end when memory runs out; what it runs is as any other program.
  const plain = ["choom", "-n", "0", "--"];
  const spaces = ["unshare", "--mount", "--pid", "--fork", "--kill-child", "--mount-proc"];
  return {
    cmd: [
      ...deaf,
      ...tied,
      ...plain,
      ...(e.quiet ? QUIET : []),
      ...pin,
      ...spaces,
      "sh",
      "-c",
      script,
      "enter",
      `${kept.length + e.mounts.length}`,
      `${kept.length}`,
      ...kept.flat(),
      ...e.mounts.flat(),
      ...e.argv,
    ],
    env: {
      HOME: "/home/hp",
      USER: "hp",
      LOGNAME: "hp",
      SHELL: "/bin/bash",
      LANG: "C.UTF-8",
      ...e.env,
      PATH: SYSTEM,
      HP_PATH: e.env.PATH ?? PATH,
      HP_ROOT: e.root,
      HP_NAME: e.name,
      HP_CWD: e.cwd,
      HP_SCRATCH: e.scratch,
      HP_AT: e.at ?? "",
      HP_CGROUP: e.cgroup ?? "",
      HP_TTY: e.tty ? "1" : "",
    },
  };
}
