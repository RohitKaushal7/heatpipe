// Runs inside a test container and stands in for the cloud: cloud-init's part at a machine's first boot, and the metadata
// address. A container without /etc/heatpipe-test/meta.json is a machine someone made by hand, and has neither.
import { createVerify, X509Certificate } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

export type Meta = {
  id: string;
  name: string;
  tags: string[];
  key: string;
  userData: string;
  /** DigitalOcean's metadata without it. */
  cloud?: "oracle";
};
type CloudConfig = {
  ssh_keys?: { ed25519_private: string; ed25519_public: string };
  write_files?: { path: string; permissions: string; content: string }[];
  runcmd?: string[][];
};

const HERE = "/etc/heatpipe-test";
const INSTANCE = `${HERE}/instance`; // the id of the machine this disk last started as
const file = Bun.file(`${HERE}/meta.json`);
const meta: Meta | null = (await file.exists()) ? await file.json() : null;
const sh = (...cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited ${r.exitCode}`);
};
const put = async (to: string, text: string, mode: string) => {
  mkdirSync(path.dirname(to), { recursive: true });
  await Bun.write(to, text);
  sh("chmod", mode, to);
};

if (process.argv[2] === "init") {
  const before = await Bun.file(INSTANCE)
    .text()
    .catch(() => "");
  if (meta && before !== meta.id) {
    const config: CloudConfig = meta.userData ? JSON.parse(meta.userData.replace(/^#cloud-config\n/, "")) : {};
    for (const f of readdirSync("/etc/ssh")) if (f.startsWith("ssh_host_")) rmSync(`/etc/ssh/${f}`);
    if (config.ssh_keys) {
      await put("/etc/ssh/ssh_host_ed25519_key", config.ssh_keys.ed25519_private, "600");
      await put("/etc/ssh/ssh_host_ed25519_key.pub", config.ssh_keys.ed25519_public, "644");
    }
    await put("/root/.ssh/authorized_keys", `${meta.key}\n`, "600");
    for (const f of config.write_files ?? []) await put(f.path, f.content, f.permissions);
    await Bun.write(INSTANCE, meta.id);
    await Bun.write(`${HERE}/runcmd.json`, JSON.stringify(config.runcmd ?? []));
  }
  if (!readdirSync("/etc/ssh").some((f) => f.startsWith("ssh_host_"))) sh("ssh-keygen", "-A");
} else if (meta) {
  sh("ip", "addr", "replace", "169.254.169.254/32", "dev", "lo");
  Bun.serve({
    hostname: "169.254.169.254",
    port: 80,
    fetch: meta.cloud === "oracle" ? oracle(meta) : digitalOcean(meta),
  });
  // Last, as cloud-init does it.
  const once = Bun.file(`${HERE}/runcmd.json`);
  if (await once.exists()) {
    const commands: string[][] = await once.json();
    rmSync(`${HERE}/runcmd.json`);
    for (const c of commands) sh(...c);
  }
}

function digitalOcean(meta: Meta): (req: Request) => Response {
  const answers: Record<string, string> = {
    id: meta.id,
    hostname: meta.name,
    tags: meta.tags.join("\n"),
    "user-data": meta.userData,
  };
  return (req) => {
    const answer = answers[new URL(req.url).pathname.replace(/^\/metadata\/v1\//, "").replace(/\/$/, "")];
    return answer === undefined ? new Response("not found", { status: 404 }) : new Response(answer);
  };
}

/** Oracle's metadata, its login and as much of its API as a machine uses, all at the one address. What it was asked for is in the file
 * `asked`; the file `refuses` names what it refuses. */
function oracle(meta: Meta): (req: Request) => Promise<Response> {
  const dir = `${HERE}/oracle`;
  mkdirSync(dir, { recursive: true });
  if (!existsSync(`${dir}/cert.pem`)) {
    const subject = `/OU=opc-tenant:ocid1.tenancy.oc1..test/OU=opc-instance:${meta.id}/CN=${meta.id}`;
    const made = ["-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`, "-subj", subject];
    sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", ...made);
  }
  const text = (name: string) => readFileSync(name, "utf8");
  const [cert, key] = [text(`${dir}/cert.pem`), text(`${dir}/key.pem`)];
  const answers: Record<string, string> = {
    ...{ "instance/id": meta.id, "instance/displayName": meta.name, "instance/canonicalRegionName": "ap-test-1" },
    "instance/regionInfo/realmDomainComponent": "oraclecloud.com",
    "instance/freeformTags/": JSON.stringify({ heatpipe: meta.tags.find((t) => t !== "heatpipe") }, null, 2),
    ...{ "identity/cert.pem": cert, "identity/key.pem": key, "identity/intermediate.pem": cert },
  };
  const token = "a.b.c";
  let given = "";
  /** Whether it is signed with that key, in that name, over all that has to be. */
  const isSigned = (req: Request, url: URL, publicKey: string, keyId: string, need: string[]): boolean => {
    const parts = [...(req.headers.get("authorization") ?? "").matchAll(/(\w+)="([^"]*)"/g)];
    const p = Object.fromEntries(parts.map(([, k, v]) => [k, v])) as Record<string, string>;
    const names = (p.headers ?? "").split(" ");
    const target = `${req.method.toLowerCase()} ${url.pathname}${url.search}`;
    const what = names.map((n) => `${n}: ${n === "(request-target)" ? target : req.headers.get(n)}`).join("\n");
    if (p.keyId !== keyId || need.some((n) => !names.includes(n))) return false;
    return createVerify("RSA-SHA256")
      .update(what)
      .verify(publicKey, p.signature ?? "", "base64");
  };
  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/opc/v2/")) {
      if (req.headers.get("authorization") !== "Bearer Oracle") return new Response("no", { status: 401 });
      const answer = answers[url.pathname.slice("/opc/v2/".length)];
      return answer === undefined ? new Response("not found", { status: 404 }) : new Response(answer);
    }
    const refuses = existsSync(`${HERE}/refuses`) ? text(`${HERE}/refuses`) : "";
    const refused = () => Response.json({ code: "NotAuthorizedOrNotFound", message: "no" }, { status: 404 });
    if (url.pathname === "/v1/x509") {
      const x = new X509Certificate(cert);
      const publicKey = x.publicKey.export({ type: "spki", format: "pem" }) as string;
      const need = ["date", "(request-target)", "x-content-sha256", "content-length", "content-type"];
      if (!isSigned(req, url, publicKey, `ocid1.tenancy.oc1..test/fed-x509/${x.fingerprint}`, need))
        return new Response("a wrong signature", { status: 401 });
      const said = (await req.json()) as { certificate: string; publicKey: string };
      if (said.certificate !== cert.replace(/-----[^-]+-----|\n/g, "") || refuses.includes("login")) return refused();
      given = `-----BEGIN PUBLIC KEY-----\n${said.publicKey}\n-----END PUBLIC KEY-----\n`;
      return Response.json({ token });
    }
    if (!given || !isSigned(req, url, given, `ST$${token}`, ["date", "(request-target)", "host"]))
      return new Response("a wrong signature", { status: 401 });
    if (refuses.includes(req.method)) return refused();
    appendFileSync(`${HERE}/asked`, `${req.method} ${url.pathname}${url.search}\n`);
    return new Response(null, { status: 204 });
  };
}
