// Runs inside a test container and stands in for the cloud: cloud-init's part at a machine's first boot, and the metadata
// address. A container without /etc/heatpipe-test/meta.json is a machine someone made by hand, and has neither.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

export type Meta = { id: string; name: string; tags: string[]; key: string; userData: string };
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
  const answers: Record<string, string> = {
    id: meta.id,
    hostname: meta.name,
    tags: meta.tags.join("\n"),
    "user-data": meta.userData,
  };
  Bun.serve({
    hostname: "169.254.169.254",
    port: 80,
    fetch(req) {
      const answer = answers[new URL(req.url).pathname.replace(/^\/metadata\/v1\//, "").replace(/\/$/, "")];
      return answer === undefined ? new Response("not found", { status: 404 }) : new Response(answer);
    },
  });
  // Last, as cloud-init does it.
  const once = Bun.file(`${HERE}/runcmd.json`);
  if (await once.exists()) {
    const commands: string[][] = await once.json();
    rmSync(`${HERE}/runcmd.json`);
    for (const c of commands) sh(...c);
  }
}
