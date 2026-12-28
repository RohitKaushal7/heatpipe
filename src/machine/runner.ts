import path from "node:path";
import { parseArgs } from "node:util";
import { encode, FrameReader, type ToLaptop, type ToMachine } from "../shared/protocol.ts";
import { ArchiveError, buildBase, currentBase } from "./base.ts";
import { projectDirs } from "./dirs.ts";
import type { Running } from "./exec.ts";
import { MismatchError, sweepRuns } from "./layer.ts";
import { InstallError, runRequest } from "./run.ts";
import { openStore } from "./store.ts";

let gone = false;
process.stdout.on("error", () => {
  gone = true;
});
/** Sends a frame, and waits while the laptop is behind. */
async function send(msg: ToLaptop, body?: Uint8Array): Promise<void> {
  if (gone || process.stdout.write(encode(msg, body))) return;
  await new Promise<void>((done) => {
    process.stdout.once("drain", done);
    process.stdout.once("error", () => done());
  });
}

async function serve(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { project: { type: "string" }, name: { type: "string" } } });
  const project = projectDirs(values.project ?? "", values.name ?? "");
  const store = await openStore(path.join(project.dir, "store.git"));
  const base = await currentBase(project);
  await send({ t: "hello", have: await store.have(), base });
  void sweepRuns();

  // What the laptop asked for runs beside this loop, which stays free to hear about stdin, Ctrl-C and the laptop leaving.
  let job: Promise<void> = Promise.resolve();
  let running: Running | null = null;
  const started: Running[] = []; // (the install, if there was one, then the command)
  const early: ((r: Running) => void)[] = []; // (stdin that came before the command had started)
  const tell = (what: (r: Running) => void) => (running ? what(running) : early.push(what));
  const onStart = (r: Running, command: boolean) => {
    started.push(r);
    if (gone) r.signal("SIGKILL");
    if (!command) return;
    running = r;
    for (const what of early.splice(0)) what(r);
  };

  const reader = new FrameReader<ToMachine>();
  let parts: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    for (const { msg, body } of reader.push(chunk)) {
      if (msg.t === "part") {
        parts.push(body);
        continue;
      }
      const whole = parts.length > 0 ? Buffer.concat([...parts, body]) : body;
      parts = [];
      if (msg.t === "stdin") tell((r) => void r.stdin(body).then(() => send({ t: "stdinOk", bytes: body.length })));
      else if (msg.t === "stdinEnd") tell((r) => r.stdinEnd());
      else if (msg.t === "signal") {
        if (started.length > 0) started.at(-1)!.signal(msg.name);
        else early.push((r) => r.signal(msg.name));
      } else if (msg.t === "run")
        job = runRequest(project, store, base, msg.req, whole, send, onStart).catch((e) =>
          send({
            t: "error",
            code: e instanceof MismatchError ? "mismatch" : e instanceof InstallError ? "install" : "internal",
            message: e.message,
          }),
        );
      else if (msg.t === "buildBase")
        job = buildBase(
          project,
          store,
          msg.req,
          whole,
          (line) => void send({ t: "log", line }),
          (r) => onStart(r, false),
        ).then(
          (info) => send({ t: "base", info }),
          (e) => send({ t: "error", code: e instanceof ArchiveError ? "archive" : "base", message: e.message }),
        );
    }
  }
  gone = true;
  for (const r of started) r.signal("SIGKILL");
  await job;
}

const [command, ...args] = process.argv.slice(2);
if (command === "serve") {
  await serve(args);
  process.exit(0);
}
console.error("heatpipe's runner is started by heatpipe");
process.exit(2);
