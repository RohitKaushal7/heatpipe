import { mkdirSync } from "node:fs";
import path from "node:path";
import runnerFile from "../../dist/runner.js" with { type: "file" };
import { run } from "../shared/proc.ts";
import { encode, FrameReader, MAX_BODY, type ToLaptop, type ToMachine } from "../shared/protocol.ts";

type Frame = { msg: ToLaptop; body: Uint8Array };
export type Connection = {
  hello: Extract<ToLaptop, { t: "hello" }>;
  /** Any size of body: a large one goes ahead in parts. */
  send(msg: ToMachine, body?: Uint8Array): void;
  messages(): AsyncIterable<Frame>;
  /** Lets go of the machine; whatever still runs there for us is stopped. */
  close(): Promise<void>;
};

/** Printed by the machine's shell, before any runner, when something has to happen first. */
const NO_RUNNER = 97;
const NOT_SET_UP = 98;

function sshArgs(sshConfig?: string): string[] {
  const sockets = path.join(process.env.XDG_RUNTIME_DIR || "/tmp", "heatpipe"); // (short: ssh allows 108 bytes)
  mkdirSync(sockets, { recursive: true, mode: 0o700 });
  const options = [
    "BatchMode=yes",
    "ConnectTimeout=8",
    "ForwardAgent=no",
    "ForwardX11=no",
    "ControlMaster=auto",
    "ControlPersist=10m",
    `ControlPath=${sockets}/%C`,
    "ServerAliveInterval=15",
  ];
  return ["ssh", "-T", ...(sshConfig ? ["-F", sshConfig] : []), ...options.flatMap((o) => ["-o", o])];
}

export async function connect(
  host: string,
  project: { key: string; name: string },
  o: { sshConfig?: string } = {},
): Promise<Connection> {
  const ssh = [...sshArgs(o.sshConfig), host];
  const runner = await Bun.file(runnerFile).bytes();
  const file = `/var/lib/heatpipe/runner-${new Bun.CryptoHasher("sha256").update(runner).digest("hex").slice(0, 16)}.js`;
  const start =
    `command -v bun >/dev/null || exit ${NOT_SET_UP}; test -f ${file} || exit ${NO_RUNNER}; ` +
    `exec bun ${file} serve --project ${project.key} --name ${project.name}`;
  for (let tries = 0; ; tries++) {
    const c = await open([...ssh, start]);
    if ("hello" in c) return c;
    if (c.code === NO_RUNNER && tries === 0) {
      const part = `${file}.part.${crypto.randomUUID().slice(0, 8)}`; // (moved into place whole)
      await run([...ssh, `mkdir -p /var/lib/heatpipe && cat > ${part} && mv ${part} ${file}`], { input: runner });
      continue;
    }
    if (c.code === NOT_SET_UP)
      throw new Error(`${host} isn't set up for heatpipe. Run machine/setup.sh there as root.`);
    throw new Error(`Couldn't reach ${host}: ${c.stderr.trim().split("\n").at(-1) || `ssh exited ${c.code}`}`);
  }
}

async function open(cmd: string[]): Promise<Connection | { code: number; stderr: string }> {
  // In a session of its own: Ctrl-C in a terminal goes to every process there, and would cut the line to the command before it
  // could clean up. We pass it on ourselves. When heatpipe ends, so does ssh, since its stdin closes.
  const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
  const stderr = new Response(proc.stderr).text();
  const frames = readFrames(proc.stdout);
  const first = await frames.next().catch(async (e) => {
    proc.kill();
    throw e;
  });
  if (first.done) return { code: await proc.exited, stderr: await stderr };
  if (first.value.msg.t !== "hello") throw new Error(`expected a hello from the runner, but got ${first.value.msg.t}`);
  return {
    hello: first.value.msg,
    send(msg, body = new Uint8Array()) {
      let at = 0;
      for (; body.length - at > MAX_BODY; at += MAX_BODY)
        proc.stdin.write(encode({ t: "part" }, body.subarray(at, at + MAX_BODY)));
      proc.stdin.write(encode(msg, body.subarray(at)));
      proc.stdin.flush();
    },
    messages: () => frames,
    async close() {
      proc.stdin.end();
      const left = await Promise.race([proc.exited.then(() => true), Bun.sleep(2000).then(() => false)]);
      if (!left) proc.kill();
      await proc.exited;
    },
  };
}

async function* readFrames(stream: ReadableStream<Uint8Array>): AsyncGenerator<Frame> {
  const reader = new FrameReader<ToLaptop>();
  for await (const chunk of stream) yield* reader.push(chunk);
}
