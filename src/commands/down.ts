import { askDaemon } from "../laptop/ask.ts";
import type { Down } from "../laptop/keeper.ts";
import type { FromDaemon, ToDaemon } from "../laptop/messages.ts";
import { clean, cut } from "../status/sheet.ts";
import { say, UsageError } from "./common.ts";

/** One question to the daemon, and its answer. */
export async function askOnce(msg: ToDaemon): Promise<FromDaemon> {
  const { wire, hear } = await askDaemon();
  await wire.send(msg);
  for (;;) {
    const got = await hear();
    if (!got) throw new Error("heatpipe's daemon ended before it answered. Try again.");
    if (got.t === "log") say(`heatpipe: ${got.line}`);
    else {
      wire.close();
      if (got.t === "refused") throw new Error(got.message);
      return got;
    }
  }
}

/** Has the daemon delete a machine, which it only does with one that heatpipe made. */
export async function deleteMachine(o: { name?: string; force: boolean; stray?: boolean }): Promise<Down> {
  const got = await askOnce({ t: "down", ...o });
  if (got.t !== "down") throw new Error("heatpipe's daemon gave no answer that makes sense");
  return got;
}

/** Deletes the machine because a person says so. An agent has to be explicit about what that ends. */
export async function downCommand(args: string[]): Promise<number> {
  const force = args.includes("--force");
  const [name, more] = args.filter((a) => a !== "--force");
  if (more || name?.startsWith("-")) throw new UsageError("heatpipe down [--force] [MACHINE]");
  const terminal = process.stdin.isTTY && process.stderr.isTTY;
  let got = await deleteMachine({ name, force });
  if (got.busy) {
    const status = await askOnce({ t: "status" });
    const all = status.t === "status" ? status.status.running : [];
    const its = all.filter((r) => r.machine === got.machine);
    const running = its.map((r) => `"${cut(clean(r.command), 200)}"`).join(", ");
    const what = `${got.message}${running ? ` It is running ${running}.` : ""}`;
    if (!terminal) throw new Error(`${what} Use --force to delete it all the same.`);
    if (!/^y(es)?$/i.test(prompt(`${what} Delete it all the same? [y/N]`) ?? "")) return 1;
    got = await deleteMachine({ name, force: true });
  } else if (got.stray) {
    if (!terminal) throw new Error(`${got.message} A person has to delete it, in a terminal.`);
    if (prompt(`${got.message}\nType its name to delete it:`) !== name) return 1;
    got = await deleteMachine({ name, force: true, stray: true });
  }
  if (!got.ok) throw new Error(got.message);
  say(`heatpipe: ${got.message}`);
  return 0;
}
