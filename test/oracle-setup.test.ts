import { expect, test } from "bun:test";
import { createPublicKey, createSign, createVerify } from "node:crypto";
import { newKey, readPaste, setupBlock } from "../src/laptop/oracle-setup.ts";

const LINES = [
  "tenancy=ocid1.tenancy.oc1..aaaa",
  "user=ocid1.user.oc1..bbbb",
  "compartment=ocid1.compartment.oc1..cccc",
  "subnet=ocid1.subnet.oc1.ap-test-1.dddd",
  "region=ap-test-1",
  "ads=slSq:AP-TEST-1-AD-1,slSq:AP-TEST-1-AD-2",
];

test("a new key: the fingerprint is Oracle's, and the public half fits the private one", () => {
  const k = newKey();
  expect(k.fingerprint).toMatch(/^([0-9a-f]{2}:){15}[0-9a-f]{2}$/);
  const der = createPublicKey(k.public).export({ type: "spki", format: "der" });
  expect(k.fingerprint.replaceAll(":", "")).toBe(new Bun.CryptoHasher("md5").update(der).digest("hex"));
  const signature = createSign("RSA-SHA256").update("x").sign(k.pem);
  expect(createVerify("RSA-SHA256").update("x").verify(k.public, signature)).toBe(true);
  expect(newKey().fingerprint).not.toBe(k.fingerprint);
});

test("the block is one that bash can read, with the public half of the key and nothing of the private one", async () => {
  const k = newKey();
  const block = setupBlock(k);
  expect(block).toStartWith("bash <<'HEATPIPE'\n");
  expect(block).toEndWith("\nHEATPIPE");
  expect(block).toContain(`KEY='${k.public.trim()}'`);
  expect(block).toContain(`FP=${k.fingerprint}`);
  expect(block).not.toContain("PRIVATE");
  expect(block).not.toMatch(/@[A-Z]+@/);
  const inside = block.split("\n").slice(1, -1).join("\n");
  expect(inside).not.toContain("HEATPIPE");
  const checked = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(inside) });
  expect([checked.exitCode, checked.stderr.toString()]).toEqual([0, ""]);
  // It gives no machine the right to delete anything, and the user none outside its compartment.
  const rules = inside.match(/Allow [^"\\]+/g)!;
  expect(rules.length).toBe(6);
  for (const r of rules)
    expect(r).toMatch(/compartment id \$C|read resource-availability in tenancy|compute-capacity-reports in tenancy/);
  expect(rules.filter((r) => r.includes("dynamic-group"))).toEqual([
    "Allow dynamic-group heatpipe-machines to use instances in compartment id $C where request.instance.id = target.instance.id",
  ]);
});

test("what it prints is read, with whatever else was copied along", () => {
  const k = newKey();
  const all = ["6/6 network", "", "Done. Copy these lines back to heatpipe:", ...LINES, "me@cloudshell:~ (ap-test-1)$"];
  const got = readPaste(all, k);
  expect(got).toEqual({
    key: {
      ...{ tenancy: "ocid1.tenancy.oc1..aaaa", user: "ocid1.user.oc1..bbbb" },
      ...{ compartment: "ocid1.compartment.oc1..cccc", subnet: "ocid1.subnet.oc1.ap-test-1.dddd" },
      ...{ region: "ap-test-1", ads: ["slSq:AP-TEST-1-AD-1", "slSq:AP-TEST-1-AD-2"] },
      ...{ fingerprint: k.fingerprint, key: k.pem },
    },
  });
  expect(readPaste([LINES.map((l) => `  ${l}  `).join(" ")], k)).toEqual(got); // (all in one line)
});

test("half a paste, or one of something else, says what is missing", () => {
  const k = newKey();
  expect(readPaste(LINES.slice(0, 3), k)).toEqual({ missing: ["subnet", "region", "ads"] });
  expect(readPaste(["user=me", "region=somewhere else"], k)).toEqual({
    missing: ["tenancy", "user", "compartment", "subnet", "region", "ads"],
  });
  expect(readPaste([], k)).toEqual({ missing: ["tenancy", "user", "compartment", "subnet", "region", "ads"] });
});
