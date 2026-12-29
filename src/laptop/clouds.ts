import type { Cloud } from "./cloud.ts";
import type { CloudAccount } from "./config.ts";
import { digitalOcean } from "./digitalocean.ts";

/** The cloud an account is in. */
export function openCloud(_a: Pick<CloudAccount, "cloud"> | null, token: string): Cloud {
  return digitalOcean(token);
}
