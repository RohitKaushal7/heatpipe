export class ProcError extends Error {
  constructor(
    readonly cmd: string[],
    readonly code: number,
    readonly stderr: string,
  ) {
    super(`${cmd.slice(0, 4).join(" ")}… exited ${code}: ${stderr.trim() || "(no output)"}`);
  }
}

export type RunOptions = {
  cwd?: string;
  /** Added to this process's environment; undefined removes a name. */
  env?: Record<string, string | undefined>;
  input?: Uint8Array | string;
  allowFail?: boolean;
};

export async function run(
  cmd: string[],
  o: RunOptions = {},
): Promise<{ code: number; stdout: Uint8Array; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd: o.cwd,
    env: { ...process.env, ...o.env },
    stdin: o.input === undefined ? "ignore" : typeof o.input === "string" ? Buffer.from(o.input) : o.input,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 && !o.allowFail) throw new ProcError(cmd, code, stderr);
  return { code, stdout, stderr };
}
