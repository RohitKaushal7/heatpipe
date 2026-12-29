import type { Cloud } from "./cloud.ts";
import type { CloudAccount } from "./config.ts";
import { digitalOcean } from "./digitalocean.ts";
import { oracleCloud } from "./oracle.ts";

/** The cloud an account is in. */
export function openCloud(a: Pick<CloudAccount, "cloud" | "size" | "disk"> | null, token: string): Cloud {
  // (an account that is gone from the configuration can still have a machine to look after: its token tells the cloud)
  const isOracle = a ? a.cloud === "oracle" : token.startsWith("{");
  return isOracle ? oracleCloud(token, { size: a?.size, disk: a?.disk }) : digitalOcean(token);
}
