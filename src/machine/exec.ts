import { type Enter, enterCommand } from "./enter.ts";

export type Running = {
  done: Promise<{ code: number; signal: string | null }>;
  stdin(bytes: Uint8Array): void;
  stdinEnd(): void;
  /** To the command and everything it started, as Ctrl-C in a terminal. */
  signal(name: "SIGINT" | "SIGTERM" | "SIGKILL"): void;
};

export function startCommand(e: Enter, out: (stream: 1 | 2, bytes: Uint8Array) => Promise<void>): Running {
  const { cmd, env } = enterCommand(e);
  const proc = Bun.spawn(cmd, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
  const pass = async (stream: 1 | 2, from: ReadableStream<Uint8Array>) => {
    for await (const chunk of from) await out(stream, chunk);
  };
  const both = Promise.all([pass(1, proc.stdout), pass(2, proc.stderr)]);
  // (a command that stops reading, like `head`, breaks the pipe: that is its business)
  const quietly = (write: () => unknown) => void Promise.try(write).catch(() => {});
  return {
    done: proc.exited.then(async (code) => {
      await both;
      return { code, signal: proc.signalCode === null ? null : `${proc.signalCode}` };
    }),
    stdin: (bytes) =>
      quietly(() => {
        proc.stdin.write(bytes);
        return proc.stdin.flush();
      }),
    stdinEnd: () => quietly(() => proc.stdin.end()),
    signal(name) {
      try {
        process.kill(-proc.pid, name);
      } catch {} // (it has ended)
    },
  };
}
