import path from "node:path";
import { parseArgs } from "node:util";
import { encode, FrameReader, type ToLaptop, type ToMachine } from "../shared/protocol.ts";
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
  await send({ t: "hello", have: await store.have(), base: null });
  const reader = new FrameReader<ToMachine>();
  for await (const chunk of Bun.stdin.stream()) {
    for (const { msg } of reader.push(chunk))
      await send({ t: "error", code: "internal", message: `${msg.t} isn't known` });
  }
}

process.stdout.on("error", () => process.exit(1)); // (the laptop is gone)
const [command, ...args] = process.argv.slice(2);
if (command === "serve") await serve(args);
else {
  console.error("heatpipe's runner is started by heatpipe");
  process.exit(2);
}
