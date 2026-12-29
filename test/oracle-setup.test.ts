import { expect, test } from "bun:test";
import { createPublicKey, createSign, createVerify } from "node:crypto";
import { newKey, readPaste, setupBlock } from "../src/laptop/oracle-setup.ts";
import type { Fail, OciState, Thing } from "./cloud/oci.ts";
import { executable, tempDir } from "./fixtures.ts";

const id = (of: string) => `ocid1.${of}.${"a7".repeat(30)}`;
const LINES = [
  `tenancy=${id("tenancy.oc1.")}`,
  `user=${id("user.oc1.")}`,
  `compartment=${id("compartment.oc1.")}`,
  `subnet=${id("subnet.oc1.ap-test-1")}`,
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
    "Allow dynamic-group heatpipe-machines to use instances in compartment id $C where all {request.instance.id = target.instance.id, request.permission = 'INSTANCE_POWER_ACTIONS'}",
  ]);
});

test("what it prints is read, with whatever else was copied along", () => {
  const k = newKey();
  const all = ["6/6 network", "", "Done. Copy these lines back to heatpipe:", ...LINES, "me@cloudshell:~ (ap-test-1)$"];
  const got = readPaste(all, k);
  expect(got).toEqual({
    key: {
      ...{ tenancy: id("tenancy.oc1."), user: id("user.oc1.") },
      ...{ compartment: id("compartment.oc1."), subnet: id("subnet.oc1.ap-test-1") },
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
  const cut = LINES.map((l) => (l.startsWith("user=") ? l.slice(0, -5) : l));
  expect(readPaste(cut, k)).toEqual({ missing: ["user"] });
  expect(readPaste([], k)).toEqual({ missing: ["tenancy", "user", "compartment", "subnet", "region", "ads"] });
});

/** An Oracle account to paste the block into, with a stand-in for Oracle's command-line tool. */
async function cloudShell(o: { things?: Thing[]; fail?: Fail[]; region?: string } = {}) {
  const me: Thing = { id: "me", kind: "user", name: "me", state: "ACTIVE", email: "me@example.com" };
  const first: OciState = { things: [me, ...(o.things ?? [])], fail: o.fail ?? [], calls: [], home: "ap-test-1" };
  const tool = new URL("./cloud/oci.ts", import.meta.url).pathname;
  const dir = await tempDir({
    oci: `#!/bin/sh\nexec ${process.execPath} ${tool} "$@"\n`,
    state: JSON.stringify(first),
  });
  await executable(`${dir}/oci`);
  const state = async (): Promise<OciState> => JSON.parse(await Bun.file(`${dir}/state`).text());
  return {
    state,
    /** Everything that isn't gone, but the person themselves. */
    things: async () => (await state()).things.filter((t) => t.id !== "me" && !/TERMINATED|DELETED/.test(t.state)),
    async change(what: (s: OciState) => void) {
      const s = await state();
      what(s);
      await Bun.write(`${dir}/state`, JSON.stringify(s));
    },
    async paste(k = newKey()) {
      const env = {
        ...{ PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir, OCI_STATE: `${dir}/state`, FINGERPRINT: k.fingerprint },
        ...{ OCI_TENANCY: "the-tenancy", OCI_REGION: o.region ?? "ap-test-1", OCI_CS_USER_OCID: "me", WAIT: "0" },
      };
      const proc = Bun.spawn(["bash", "-c", setupBlock(k)], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, out, err, ids: out.split("\n").filter((l) => /^\w+=/.test(l)) };
    },
  };
}
const kinds = (things: Thing[]) =>
  Object.fromEntries([...Map.groupBy(things, (t) => t.kind)].map(([k, all]) => [k, all.length]));
const ONE_OF_EACH = {
  ...{ compartment: 1, group: 1, user: 1, member: 1, key: 1, policy: 2, "dynamic-group": 1 },
  ...{ vcn: 1, "internet-gateway": 1, "route-table": 1, subnet: 1 },
};

test("the block, run: one of everything, also when it is pasted again, and it says the same", async () => {
  const s = await cloudShell();
  const k = newKey();
  const first = await s.paste(k);
  expect([first.code, first.err]).toEqual([0, ""]);
  expect(kinds(await s.things())).toEqual(ONE_OF_EACH);
  expect(first.ids.map((l) => l.split("=")[0])).toEqual(["tenancy", "user", "compartment", "subnet", "region", "ads"]);
  const again = await s.paste(k);
  expect([again.code, again.ids]).toEqual([0, first.ids]);
  expect(kinds(await s.things())).toEqual(ONE_OF_EACH);
  const user = (await s.things()).find((t) => t.kind === "user")!;
  expect(user.email).toBe("me+heatpipe@example.com");
}, 30_000);

test("a second laptop gets a key of its own, and a fourth is told that there are three", async () => {
  const s = await cloudShell();
  for (const n of [1, 2, 3]) {
    expect((await s.paste()).code).toBe(0);
    expect(kinds(await s.things())).toEqual({ ...ONE_OF_EACH, key: n });
  }
  const fourth = await s.paste();
  expect(fourth.code).toBe(1);
  expect(fourth.err).toContain("three keys");
}, 60_000);

test("set up again after the compartment was deleted: the machines' rule is about the new one", async () => {
  const s = await cloudShell();
  await s.paste();
  const gone = ["compartment", "vcn", "internet-gateway", "subnet"];
  await s.change((now) => {
    for (const t of now.things)
      if (gone.includes(t.kind)) t.state = t.kind === "compartment" ? "DELETED" : "TERMINATED";
  });
  const again = await s.paste();
  expect([again.code, again.err]).toEqual([0, ""]);
  const things = await s.things();
  const now = things.find((t) => t.kind === "compartment")!.id;
  expect(again.ids).toContain(`compartment=${now}`);
  expect(things.find((t) => t.kind === "dynamic-group")!["matching-rule"]).toContain(`'${now}'`);
  for (const p of things.filter((t) => t.kind === "policy")) expect(p.statements).toContain(now);
}, 30_000);

const STRANGERS: [string, Partial<Thing>][] = [
  ["compartment", {}],
  ["user", {}],
  ["group", {}],
  ["policy", { statements: '["Allow group Admins to manage all-resources in tenancy"]' }],
  ["dynamic-group", { "matching-rule": "instance.id = 'x'" }],
];
for (const [kind, more] of STRANGERS)
  test(`a ${kind} called heatpipe that somebody else made isn't touched, and the block says so`, async () => {
    const name = kind === "dynamic-group" ? "heatpipe-machines" : "heatpipe";
    const theirs: Thing = { id: "theirs", kind, name, state: "ACTIVE", description: "Our central heating", ...more };
    const s = await cloudShell({ things: [theirs] });
    const r = await s.paste();
    expect(r.code).toBe(1);
    expect(r.err).toContain(`There is already a ${kind} named ${name}`);
    const { things, calls } = await s.state();
    expect(things.find((t) => t.id === "theirs")).toEqual(theirs);
    expect(things.some((t) => t.kind === "key")).toBe(kind === "policy" || kind === "dynamic-group");
    expect(calls.filter((c) => c.includes('"theirs"') && / (update|add-user|upload)/.test(c))).toEqual([]);
  }, 30_000);

test("what fails after it was done isn't done twice", async () => {
  for (const call of ["iam compartment create", "network vcn create", "network subnet create", "iam user create"]) {
    const s = await cloudShell({ fail: [{ call, times: 1, says: "NotAuthorizedOrNotFound", after: true }] });
    const r = await s.paste();
    expect([call, r.code]).toEqual([call, 0]);
    expect([call, kinds(await s.things())]).toEqual([call, ONE_OF_EACH]);
  }
}, 60_000);

test("Oracle is slow to know what is new: it is asked again. What it refuses stops everything", async () => {
  const slow = await cloudShell({
    fail: [
      { call: "iam policy create", times: 2, says: "NotAuthorizedOrNotFound" },
      { call: "network vcn list", times: 3, says: "NotAuthorizedOrNotFound" },
    ],
  });
  expect((await slow.paste()).code).toBe(0);
  expect(kinds(await slow.things())).toEqual(ONE_OF_EACH);
  const refused = await cloudShell({ fail: [{ call: "iam group create", times: 99, says: "QuotaExceeded" }] });
  const r = await refused.paste();
  expect([r.code, r.ids]).toEqual([1, []]);
  expect(r.err).toContain("QuotaExceeded");
  expect(r.err).toContain("safe to paste this again");
  expect(kinds(await refused.things())).toEqual({ compartment: 1 });
}, 60_000);

test("with another region chosen in the console, users and rules are made at home, and the network where it was chosen", async () => {
  const s = await cloudShell({ region: "eu-other-1" });
  const r = await s.paste();
  expect([r.code, r.err]).toEqual([0, ""]);
  expect(r.ids).toContain("region=eu-other-1");
}, 30_000);

test("somebody without an email in this account can paste it too", async () => {
  const s = await cloudShell({ fail: [{ call: "iam user get", times: 99, says: "NotAuthorizedOrNotFound" }] });
  expect((await s.paste()).code).toBe(0);
  expect((await s.things()).find((t) => t.kind === "user")!.email).toBeUndefined();
}, 30_000);
