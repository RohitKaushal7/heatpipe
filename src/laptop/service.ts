import { mkdirSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { run } from "../shared/proc.ts";

// heatpipe's part of the user's systemd: the daemon, so that it belongs to no terminal and no agent, and the check every 15
// minutes. Where there is no systemd the commands start the daemon themselves, and there is no check.

type Places = { units: string; systemctl: string | null };
const places = (): Places => ({
  units: path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "systemd/user"),
  systemctl: Bun.which("systemctl"),
});

function unitsFor(program: string): Record<string, string> {
  const start = `"${program.replaceAll("%", "%%")}"`;
  return {
    "heatpipe.service": `[Unit]
Description=heatpipe's daemon. A command starts it when it needs one, and it ends by itself

[Service]
ExecStart=${start} daemon
KillMode=mixed
TimeoutStopSec=15
`,
    "heatpipe-check.service": `[Unit]
Description=Delete heatpipe's machines that nobody uses, should its daemon have failed to

[Service]
Type=oneshot
ExecStart=${start} check
TimeoutStartSec=10min
`,
    "heatpipe-check.timer": `[Unit]
Description=Look every 15 minutes, and on waking, whether heatpipe left a machine behind

[Timer]
OnCalendar=*:0/15
Persistent=true

[Install]
WantedBy=timers.target
`,
  };
}
const readUnit = (o: Places, name: string) => {
  try {
    return readFileSync(path.join(o.units, name), "utf8");
  } catch {
    return null;
  }
};
/** Installs the services for this program, and says what it wrote. Nothing if they are there, or if there is no systemd. */
export async function installService(program: string, o: Places = places()): Promise<string[]> {
  const units = unitsFor(program);
  const changed = Object.keys(units).filter((name) => readUnit(o, name) !== units[name]);
  if (changed.length === 0) return [];
  if (!o.systemctl || !(await Bun.file(o.systemctl).exists())) return [];
  mkdirSync(o.units, { recursive: true });
  for (const name of changed) await writeFile(path.join(o.units, name), units[name]!);
  await run([o.systemctl!, "--user", "daemon-reload"]);
  await run([o.systemctl!, "--user", "enable", "--now", "heatpipe-check.timer"]);
  return changed.map((name) => path.join(o.units, name));
}

export async function removeService(o: Places = places()): Promise<void> {
  const names = Object.keys(unitsFor("")).filter((name) => readUnit(o, name) !== null);
  if (names.length === 0) return;
  if (o.systemctl) await run([o.systemctl, "--user", "disable", "--now", "heatpipe-check.timer"], { allowFail: true });
  for (const name of names) await rm(path.join(o.units, name), { force: true });
  if (o.systemctl) await run([o.systemctl, "--user", "daemon-reload"], { allowFail: true });
}

/** Whether systemd would start this very program. */
export const isInstalled = (program: string, o: Places = places()): boolean =>
  Object.entries(unitsFor(program)).every(([name, text]) => readUnit(o, name) === text);

/** Has systemd start the daemon. False if it can't. */
export async function startService(program: string, o: Places = places()): Promise<boolean> {
  if (!o.systemctl || !isInstalled(program, o)) return false;
  return (await run([o.systemctl, "--user", "start", "heatpipe.service"], { allowFail: true })).code === 0;
}
