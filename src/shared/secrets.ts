import path from "node:path";

/** New files that are never sent, whatever a project says, and never taken from a machine unasked. Tracked ones are in the repo
 * already. */
export const NEVER_SENT = [".env", ".env.*", "*.pem", "*.key", "*.p12", "id_rsa*", "id_ed25519*"];

const SECRETS = NEVER_SENT.map((p) => new Bun.Glob(p));
export const looksSecret = (file: string): boolean => SECRETS.some((g) => g.match(path.basename(file)));
