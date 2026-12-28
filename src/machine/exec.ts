import type { Size } from "../shared/protocol.ts";
import { type Enter, enterCommand } from "./enter.ts";

export type Running = {
  done: Promise<{ code: number; signal: string | null }>;
  /** Done when the command has taken it, or no longer can. */
  stdin(bytes: Uint8Array): Promise<void>;
  stdinEnd(): void;
  /** To the command and everything it started, as Ctrl-C in a terminal. */
  signal(name: "SIGINT" | "SIGTERM" | "SIGKILL"): void;
  /** If it has a terminal. */
  resize(size: Size): void;
};

type Out = (stream: 1 | 2, bytes: Uint8Array) => Promise<void>;
const signalAll = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(-pid, name);
  } catch {} // (it has ended)
};

/** With a terminal both streams are one, as on any screen. */
function startInTerminal(e: Enter, size: Size, out: Out): Running {
  const { cmd, env } = enterCommand(e);
  const drained = Promise.withResolvers<void>();
  let last: Promise<unknown> = Promise.resolve();
  const proc = Bun.spawn(cmd, {
    env,
    terminal: {
      ...size,
      data(_, bytes) {
        last = out(1, Uint8Array.from(bytes));
      },
      exit: () => drained.resolve(),
    },
  });
  const terminal = proc.terminal!;
  return {
    done: proc.exited.then(async (code) => {
      await Promise.race([drained.promise, Bun.sleep(300)]); // (what it printed last)
      await last;
      terminal.close();
      return { code, signal: proc.signalCode === null ? null : `${proc.signalCode}` };
    }),
    stdin: async (bytes) => void (terminal.closed || terminal.write(bytes)),
    stdinEnd() {}, // (a terminal has no end: ^D is a key like others)
    signal: (name) => signalAll(proc.pid, name),
    resize: ({ cols, rows }) => void (terminal.closed || terminal.resize(cols, rows)),
  };
}

export function startCommand(e: Enter, out: Out): Running {
  if (e.tty) return startInTerminal(e, e.tty, out);
  const { cmd, env } = enterCommand(e);
  const proc = Bun.spawn(cmd, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
  const pass = async (stream: 1 | 2, from: ReadableStream<Uint8Array>) => {
    for await (const chunk of from) await out(stream, chunk);
  };
  const both = Promise.all([pass(1, proc.stdout), pass(2, proc.stderr)]);
  // (a command that stops reading, like `head`, breaks the pipe: that is its business)
  const quietly = (write: () => unknown) =>
    Promise.try(write).then(
      () => {},
      () => {},
    );
  return {
    done: proc.exited.then(async (code) => {
      await both;
      return { code, signal: proc.signalCode === null ? null : `${proc.signalCode}` };
    }),
    stdin: (bytes) =>
      quietly(async () => {
        proc.stdin.write(bytes);
        await proc.stdin.flush();
      }),
    stdinEnd: () => void quietly(() => proc.stdin.end()),
    signal: (name) => signalAll(proc.pid, name),
    resize() {},
  };
}
