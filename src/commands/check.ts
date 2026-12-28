import path from "node:path";
import { type Asked, check } from "../laptop/check.ts";
import { isCloud, readAccounts } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { digitalOcean } from "../laptop/digitalocean.ts";
import { openLink } from "../laptop/link.ts";
import { ownKey } from "../laptop/make.ts";
import { configDir, socketDir, stateRoot } from "../laptop/places.ts";
import type { MachineEntry } from "../laptop/rules.ts";
import { readToken } from "../laptop/token.ts";
import { openTunnel } from "../laptop/tunnel.ts";
import type { ToLaptop, ToMachine } from "../shared/protocol.ts";
import { realClock, times } from "../shared/times.ts";

/** `heatpipe check`, which a timer runs every 15 minutes. */
export async function checkCommand(): Promise<number> {
  const db = openDb(stateRoot());
  if (db.machines().length === 0) return 0;
  const accounts = (await readAccounts(configDir())).filter(isCloud);
  const key = await ownKey(stateRoot());
  const said = await check({
    ...{ db, clock: realClock, reach: (e) => reach(e, key.file) },
    async cloudFor(name) {
      const token = await readToken(name);
      const idle = (accounts.find((a) => a.name === name)?.idleMinutes ?? 10) * times().minute;
      return token ? { cloud: digitalOcean(token), idle } : null;
    },
  });
  for (const line of said) process.stdout.write(`heatpipe: ${line}\n`);
  return 0;
}

/** Asks a runner over a connection of its own: the daemon's may be the trouble. */
async function reach(e: MachineEntry, keyFile: string): Promise<Asked | null> {
  const socket = path.join(socketDir(), `c-${process.pid}-${e.name.slice(-6)}`);
  const to = { name: e.name, address: e.address!, hostKey: e.hostKey, keyFile };
  const tunnel = await openTunnel(to, socket).catch(() => null);
  if (!tunnel) return null;
  const link = await openLink(socket).catch(() => null);
  const ask = async <T extends ToLaptop["t"]>(msg: ToMachine, kind: T) => {
    if (!link || !(await link.wire.send(msg))) return null;
    const next = await Promise.race([link.frames.next(), Bun.sleep(8000).then(() => null)]);
    const got = next?.value?.msg;
    return got?.t === kind ? (got as Extract<ToLaptop, { t: T }>) : null;
  };
  const stop = () => {
    link?.close();
    tunnel.close();
  };
  const answer = await ask({ t: "how" }, "use");
  if (answer) return { use: answer.use, close: async () => (await ask({ t: "close" }, "closed"))?.ok ?? false, stop };
  stop();
  return null;
}
