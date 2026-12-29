import { type Cloud, type CloudName, TITLES } from "./cloud.ts";
import type { CloudAccount } from "./config.ts";
import { digitalOcean } from "./digitalocean.ts";
import { oracleCloud } from "./oracle.ts";

type About = Pick<CloudAccount, "cloud" | "size" | "disk">;

/** Whose token it is. Oracle's is a key and what belongs to it, as JSON. */
export const cloudOfToken = (token: string): CloudName => (token.startsWith("{") ? "oracle" : "digitalocean");

/** The cloud an account is in. What is stored for another cloud isn't used, and above all not sent there: an account can have been moved,
 * or a name used again. */
export function openCloud(a: About | null, token: string): Cloud {
  const cloud = cloudOfToken(token);
  if (a && a.cloud !== cloud)
    throw new Error(
      `This account is at ${TITLES[a.cloud]}, but what heatpipe has stored for it is for ${TITLES[cloud]}. Run heatpipe init in a terminal.`,
    );
  return cloud === "oracle" ? oracleCloud(token, { size: a?.size, disk: a?.disk }) : digitalOcean(token);
}
/** The cloud that an account's machines are in, to look after them. The configuration may name another by now. */
export const cloudFor = (a: About | null, token: string): Cloud =>
  openCloud(a?.cloud === cloudOfToken(token) ? a : null, token);
