import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { run } from "../shared/proc.ts";
import { HOME } from "./dirs.ts";
import { QUIET } from "./enter.ts";
import { RUNS } from "./layer.ts";
import { APT_ENV } from "./tools.ts";

/** Where setup.sh notes what it did. */
const LIB = "/usr/local/lib/heatpipe";
const note = (name: string) =>
  Bun.file(path.join(LIB, name))
    .text()
    .then(
      (t) => t.trim(),
      () => "",
    );

/** What was set up here for all projects: heatpipe's own part by its version, and the day of Ubuntu's last updates. */
export async function setupHere(): Promise<Record<string, string>> {
  const [heatpipe, updates] = await Promise.all([note("setup-version"), note("updated-at")]);
  return { ...(heatpipe && { heatpipe }), ...(updates && { updates }) };
}

/** Removes everything that runs left, so that a saved machine holds only what came from setup, main and the projects' own
 * preparations. Nothing may be running. */
export async function prepareSave(): Promise<void> {
  const mounts = (await Bun.file("/proc/mounts").text())
    .split("\n")
    .map((l) => l.split(" ")[1] ?? "")
    .filter((at) => at.startsWith("/run/heatpipe/kept/") || at.startsWith(`${RUNS}/`));
  for (const at of mounts.reverse()) await run(["umount", "-l", at]);
  // --one-file-system: should something be mounted still, what it shows isn't to be deleted.
  const drop = (...paths: string[]) => paths.length > 0 && run(["rm", "-rf", "--one-file-system", ...paths]);
  await drop(RUNS, "/run/heatpipe/kept");
  const projects = path.join(HOME, "projects");
  for (const key of await readdir(projects).catch(() => [])) {
    const dir = path.join(projects, key);
    const left = (await readdir(dir)).filter((f) => f === "kept-runs" || f === "kept" || f.startsWith("building-"));
    await drop(...left.map((f) => path.join(dir, f)));
  }
  for (const dir of ["/tmp", "/var/tmp"])
    for (const f of await readdir(dir)) await rm(path.join(dir, f), { recursive: true, force: true }).catch(() => {});
  await run(["sh", "-c", "journalctl --rotate; journalctl --vacuum-time=1s"], { allowFail: true });
  await run(["sync"]);
  await run(["fstrim", "-a"], { allowFail: true }); // (what is free then isn't saved, and not paid for)
}

/** Ubuntu's own updates, when nothing else wants the machine. */
export async function updateSystem(): Promise<void> {
  const apt = [...QUIET, "apt-get", "-o", "DPkg::Lock::Timeout=300", "-o", "Dpkg::Options::=--force-confold", "-yq"];
  await run([...apt, "update"], { env: APT_ENV });
  await run([...apt, "dist-upgrade"], { env: APT_ENV });
  await Bun.write(path.join(LIB, "updated-at"), `${new Date().toISOString().slice(0, 10)}\n`);
}
