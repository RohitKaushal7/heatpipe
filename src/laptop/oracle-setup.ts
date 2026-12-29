import { generateKeyPairSync } from "node:crypto";
import type { OracleKey } from "./oracle.ts";
import script from "./oracle-setup.sh" with { type: "text" };

// Oracle has no page that makes a token with a few rights. So heatpipe makes a key, and a person pastes one block into Oracle's own
// terminal, which knows them already. What it prints comes back here.

/** A key for Oracle's API, which takes only this old kind. */
export type NewKey = { pem: string; public: string; fingerprint: string };
export function newKey(): NewKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const der = publicKey.export({ type: "spki", format: "der" });
  const print = new Bun.CryptoHasher("md5").update(der).digest("hex");
  return {
    pem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    public: publicKey.export({ type: "spki", format: "pem" }) as string,
    fingerprint: print.match(/../g)!.join(":"),
  };
}

/** What a person pastes. As one command, so that it stops where something fails, and doesn't close their terminal. */
export const setupBlock = (k: Pick<NewKey, "public" | "fingerprint">): string =>
  `bash <<'HEATPIPE'\n${(script as unknown as string)
    .replace("@KEY@", () => k.public.trim())
    .replace("@FINGERPRINT@", k.fingerprint)
    .trim()}\nHEATPIPE`;

/** (Their last part is always this long, so one that was cut off is noticed.) */
const ID = (kind: string) => new RegExp(`^ocid1\\.${kind}\\.[\\w.-]*\\.[a-z0-9]{60}$`);
const PARTS = {
  tenancy: ID("tenancy"),
  user: ID("user"),
  compartment: ID("compartment"),
  subnet: ID("subnet"),
  region: /^[a-z]+(-[a-z]+)+-\d+$/,
  ads: /^[\w:-]+(,[\w:-]+)*$/,
};
/** What the block printed, with anything else that was copied along. */
export function readPaste(
  lines: string[],
  k: Pick<NewKey, "pem" | "fingerprint">,
): { key: OracleKey } | { missing: string[] } {
  const found = new Map<string, string>();
  for (const word of lines.join("\n").split(/\s+/)) {
    const [, name = "", value = ""] = word.match(/^(\w+)=(.+)$/) ?? [];
    if (PARTS[name as keyof typeof PARTS]?.test(value)) found.set(name, value);
  }
  const missing = Object.keys(PARTS).filter((p) => !found.has(p));
  if (missing.length > 0) return { missing };
  const { ads, ...ids } = Object.fromEntries(found) as Record<keyof typeof PARTS, string>;
  return { key: { ...ids, ads: ads.split(","), fingerprint: k.fingerprint, key: k.pem } };
}
