import { say, UsageError } from "./common.ts";
import { askOnce } from "./down.ts";

export async function imageCommand(args: string[]): Promise<number> {
  const [what, account, more] = args;
  if (what !== "rebuild" || more) throw new UsageError("heatpipe image rebuild [ACCOUNT]");
  const got = await askOnce({ t: "rebuild", account });
  if (got.t !== "down" || !got.ok) throw new Error(got.t === "down" ? got.message : "it didn't work");
  say(`heatpipe: ${got.message}`);
  return 0;
}
