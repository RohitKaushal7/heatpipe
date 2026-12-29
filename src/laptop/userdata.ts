import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { run } from "../shared/proc.ts";
import { LIB, machineFiles } from "./machine-files.ts";
import type { Fresh } from "./make.ts";

/** What a new machine is told at creation: which host key to answer with, so that the first connection is already certain, and
 * the timer that switches it off should nobody ever come. It is JSON, which is also YAML, so nothing needs quoting. */
function userData(hostKey: { private: string; public: string }): string {
  const file = (path: string, name: string) => ({ path, permissions: "0644", content: machineFiles[name]! });
  const config = {
    disable_root: false, // (heatpipe comes in as root, which Oracle's Ubuntu wouldn't let it)
    ssh_keys: { ed25519_private: hostKey.private, ed25519_public: hostKey.public },
    write_files: [
      file(`${LIB}/off.sh`, "off.sh"),
      file(`${LIB}/oracle-stop.sh`, "oracle-stop.sh"),
      file("/etc/systemd/system/heatpipe-off.service", "heatpipe-off.service"),
      file("/etc/systemd/system/heatpipe-off.timer", "heatpipe-off.timer"),
    ],
    runcmd: [
      ["systemctl", "daemon-reload"],
      ["systemctl", "enable", "--now", "heatpipe-off.timer"],
    ],
  };
  return `#cloud-config\n${JSON.stringify(config)}\n`;
}

/** A host key and the user data that hands it over, new for every machine. The private half is kept nowhere on the laptop. */
export async function fresh(): Promise<Fresh> {
  const dir = await mkdtemp(path.join(process.env.XDG_RUNTIME_DIR || tmpdir(), "heatpipe-key-"));
  try {
    const file = path.join(dir, "key");
    await run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "heatpipe", "-f", file]);
    const [priv, pub] = await Promise.all([Bun.file(file).text(), Bun.file(`${file}.pub`).text()]);
    const hostKey = pub.trim().split(" ").slice(0, 2).join(" ");
    return { hostKey, userData: userData({ private: priv, public: hostKey }) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
