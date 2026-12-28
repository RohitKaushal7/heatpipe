import path from "node:path";
import { parseArgs } from "node:util";
import { encode, FrameReader, type ToLaptop, type ToMachine } from "../shared/protocol.ts";
import { ArchiveError, buildBase, currentBase } from "./base.ts";
import { projectDirs } from "./dirs.ts";
import { openStore } from "./store.ts";

/** Sends a frame, and waits while the laptop is behind. */
async function send(msg: ToLaptop, body?: Uint8Array): Promise<void> {
  if (!process.stdout.write(encode(msg, body))) await new Promise<void>((done) => process.stdout.once("drain", done));
}

async function serve(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { project: { type: "string" }, name: { type: "string" } } });
  const project = projectDirs(values.project ?? "", values.name ?? "");
  const store = await openStore(path.join(project.dir, "store.git"));
  await send({ t: "hello", have: await store.have(), base: await currentBase(project) });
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
      if (msg.t === "buildBase") {
        await buildBase(project, store, msg.req, whole, (line) => void send({ t: "log", line })).then(
          (info) => send({ t: "base", info }),
          (e) => send({ t: "error", code: e instanceof ArchiveError ? "archive" : "base", message: e.message }),
        );
      }
    }
  }
}

process.stdout.on("error", () => process.exit(1)); // (the laptop is gone)
const [command, ...args] = process.argv.slice(2);
if (command === "serve") await serve(args);
else {
  console.error("heatpipe's runner is started by heatpipe");
  process.exit(2);
}
