import { askDaemon } from "../laptop/ask.ts";
import { say, UsageError } from "./common.ts";

export async function downCommand(args: string[]): Promise<number> {
  const force = args.includes("--force");
  const [name, more] = args.filter((a) => a !== "--force");
  if (more || name?.startsWith("-")) throw new UsageError("heatpipe down [--force] [<machine>]");
  const { wire, hear } = await askDaemon();
  await wire.send({ t: "down", name, force });
  for (;;) {
    const got = await hear();
    if (got?.t === "log") say(`heatpipe: ${got.line}`);
    else if (got?.t === "ok") {
      say(`heatpipe: ${got.message}`);
      wire.close();
      return 0;
    } else if (got?.t === "refused") throw new Error(got.message);
    else if (!got) throw new Error("heatpipe's daemon ended before it answered. Try again.");
  }
}
