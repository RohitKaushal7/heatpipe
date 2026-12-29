// Stands in for Oracle's command-line tool, as far as the setup block uses it. What there is lies in the file $OCI_STATE:
// { things: [...], fail: [...], calls: [...] }. `fail` says which calls go wrong, how, and how often.
import { readFileSync, writeFileSync } from "node:fs";

export type Thing = {
  id: string;
  kind: string;
  name: string;
  state: string;
  description?: string;
  /** Whatever else it was made with. */
  [more: string]: unknown;
};
export type Fail = {
  /** The start of the call, as "iam user create". */
  call: string;
  times: number;
  /** What it prints. "after": it does what was asked, and then fails all the same. */
  says: string;
  after?: boolean;
};
export type OciState = { things: Thing[]; fail: Fail[]; calls: string[]; home: string };

const file = process.env.OCI_STATE!;
const s: OciState = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const words: string[] = [];
const o: Record<string, string> = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (!a.startsWith("-")) words.push(a);
  else if (["--all", "--raw-output", "--force"].includes(a)) o[a.replace(/^-+/, "")] = "yes";
  else o[a.replace(/^-+/, "")] = args[++i]!;
}
const call = words.join(" ");
s.calls.push(`${call} ${JSON.stringify(o)}`);
const end = (code: number, out: string, err = ""): never => {
  writeFileSync(file, JSON.stringify(s));
  if (out) process.stdout.write(`${out}\n`);
  if (err) process.stderr.write(`${err}\n`);
  process.exit(code);
};
const refuse = (says: string) => end(1, "", `ServiceError:\n{ "code": "${says}", "status": 404 }`);
const failing = s.fail.find((f) => call.startsWith(f.call) && f.times > 0);
if (failing) failing.times--;
if (failing && !failing.after) refuse(failing.says);

const [service, kind = "", verb = "", more = ""] = words;
// Oracle takes changes of who may do what only in the account's home region.
const region = o.region ?? process.env.OCI_REGION;
if (service === "iam" && !/^(list|get|list-users)$/.test(more || verb) && region !== s.home) refuse("NotAllowed");

const shown = (t: Thing) => ({
  ...{ id: t.id, name: t.name, description: t.description, "display-name": t.name, "lifecycle-state": t.state },
  ...{ "default-route-table-id": `routes-of-${t.id}`, email: t.email, fingerprint: t.fingerprint },
});
/** As much of JMESPath as the block uses. */
function answer(data: unknown): never {
  const q = o.query;
  if (Array.isArray(data) && data.length === 0) return end(0, ""); // (of an empty list the real one says nothing at all)
  if (!q) return end(0, JSON.stringify({ data }, null, 2));
  const list = Array.isArray(data) ? (data as Record<string, unknown>[]) : null;
  const first = q.match(/^data\[\?(.*)\] \| \[0\]\.(?:"([\w-]+)"|(\w+))$/);
  const joined = q.match(/^join\(',', data\[\]\.(\w+)\)$/);
  const one = q.match(/^data\.(?:"([\w-]+)"|(\w+))$/);
  let got: unknown;
  if (list && first) {
    const terms = first[1]!.split("&&").map((t) => t.trim().match(/^"([\w-]+)"(?:!='(\w+)')?$/)!);
    const fits = (x: Record<string, unknown>) =>
      terms.every(([, k, v]) => (v === undefined ? x[k!] === true : x[k!] !== v));
    got = list.find(fits)?.[(first[2] ?? first[3])!];
  } else if (list && q === "length(data)") got = list.length;
  else if (list && joined) got = list.map((x) => x[joined[1]!]).join(",");
  else if (!list && one) got = (data as Record<string, unknown>)[(one[1] ?? one[2])!];
  else return end(3, "", `this test's oci doesn't know the query ${q}`);
  // (as the real one: nothing found is no error)
  return got === undefined || got === null
    ? end(0, "", "Query returned empty result, no output to show.")
    : end(0, `${got}`);
}
const name = o.name ?? o["display-name"] ?? "";
const of = (k: string) => s.things.filter((t) => t.kind === k);

if (call === "iam region-subscription list") answer([{ "is-home-region": true, "region-name": s.home }]);
if (call === "iam availability-domain list") answer([{ name: "x:AD-1" }, { name: "x:AD-2" }]);
if (call === "iam group list-users")
  answer(
    of("member")
      .filter((t) => t.group === o["group-id"])
      .map(shown),
  );
if (call === "iam group add-user") {
  s.things.push({ id: o["user-id"]!, kind: "member", name: "", state: "ACTIVE", group: o["group-id"] });
  answer({ id: o["user-id"] });
}
if (call === "iam user api-key list")
  answer(
    of("key")
      .filter((t) => t.user === o["user-id"])
      .map(shown),
  );
if (call === "iam user api-key upload") {
  if (of("key").filter((t) => t.user === o["user-id"]).length >= 3) refuse("ApiKeyLimitExceeded");
  s.things.push({
    id: "key",
    kind: "key",
    name: "",
    state: "ACTIVE",
    user: o["user-id"],
    fingerprint: process.env.FINGERPRINT,
  });
  answer({ id: "key" });
}
if (verb === "list") {
  const all = of(kind).filter((t) => !name || t.name === name);
  answer(all.filter((t) => !o["vcn-id"] || t["vcn-id"] === o["vcn-id"]).map(shown));
}
if (verb === "get") {
  const id = o[`${kind}-id`];
  answer(shown(s.things.find((t) => t.kind === kind && t.id === id) ?? refuse("NotAuthorizedOrNotFound")));
}
if (verb === "update") {
  const id = o[`${kind}-id`] ?? o["rt-id"];
  const t = s.things.find((x) => x.kind === kind && x.id === id) ?? { id: id!, kind, name: "", state: "AVAILABLE" };
  if (!s.things.includes(t)) s.things.push(t);
  Object.assign(t, o, { id, name: t.name });
  answer(shown(t));
}
if (verb === "create") {
  if (of(kind).some((t) => t.name === name && !/TERMINATED|DELETED/.test(t.state)) && service === "iam")
    refuse("Conflict");
  const known = ["compartment", "user", "group", "policy", "dynamic-group"].includes(kind);
  const t: Thing = { ...o, id: `${kind}-${s.things.length + 1}`, kind, name, state: known ? "ACTIVE" : "AVAILABLE" };
  s.things.push(t);
  if (failing?.after) refuse(failing.says);
  answer(shown(t));
}
end(3, "", `this test's oci doesn't know: ${call}`);
