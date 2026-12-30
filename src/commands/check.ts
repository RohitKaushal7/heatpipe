import path from "node:path";
import { type Asked, check } from "../laptop/check.ts";
import { cloudFor } from "../laptop/clouds.ts";
import { type Account, isCloud, moreOf, readAccounts, readSettings } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { openLink } from "../laptop/link.ts";
import { ownKey } from "../laptop/make.ts";
import { sweepOutput } from "../laptop/output.ts";
import { configDir, socketDir, stateRoot } from "../laptop/places.ts";
import { whereIs } from "../laptop/process.ts";
import type { MachineEntry } from "../laptop/rules.ts";
import { readToken } from "../laptop/token.ts";
import { openTunnel } from "../laptop/tunnel.ts";
import type { ToLaptop, ToMachine } from "../shared/protocol.ts";
import { realClock, times } from "../shared/times.ts";

/** `heatpipe check`, which a timer runs every 15 minutes. */
export async function checkCommand(): Promise<number> {
  const db = openDb(stateRoot());
  const { keepOutput } = await readSettings(configDir()).catch(() => ({ keepOutput: true }));
  await sweepOutput({ stateRoot: stateRoot(), now: Date.now(), keep: keepOutput });
  if (db.machines().length === 0) return 0;
  // A mistake in the configuration is for a command to tell: the machines have to go all the same.
  const accounts = (await readAccounts(configDir()).catch((): Account[] => [])).filter(isCloud);
  const key = await ownKey(stateRoot());
  const said = await check({
    ...{ db, clock: realClock, reach: (e) => reach(e, key.file) },
    hasDaemon() {
      const daemon = db.daemon();
      return daemon !== null && whereIs(daemon.pid, daemon.start) !== "gone";
    },
    async cloudFor(name) {
      const token = await readToken(name);
      const a = accounts.find((x) => x.name === name) ?? db.account(name);
      if (!token) return null;
      const more = a ? moreOf(a) : { extraIdleMinutes: 10 };
      return {
        ...{ cloud: cloudFor(a, token), idle: (a?.idleMinutes ?? 10) * times().minute },
        ...{ extraIdle: more.extraIdleMinutes * times().minute, maxRun: (a?.maxRunHours ?? 6) * 3_600_000 },
      };
    },
  });
  for (const line of said) process.stdout.write(`heatpipe: ${line}\n`);
  return 0;
}

/** Asks a runner over a connection of its own: the daemon's may be the trouble. */
async function reach(e: MachineEntry, keyFile: string): Promise<Asked | "let in" | null> {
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
  const say = async (msg: ToMachine) => void (await link?.wire.send(msg));
  if (answer)
    return {
      use: answer.use,
      close: async () => (await ask({ t: "close", check: true }, "closed"))?.ok ?? false,
      // Each with a question after it, whose answer says that the word has arrived.
      async reopen() {
        await say({ t: "reopen" });
        await ask({ t: "how" }, "use");
      },
      async cancel(id) {
        await say({ t: "cancel", id });
        const now = await ask({ t: "how" }, "use");
        return now !== null && !now.use.runs.some((r) => r.id === id);
      },
      async off() {
        await say({ t: "off" });
        await Promise.race([link?.wire.closed, Bun.sleep(5000)]); // (closed at once, it would take the word with it)
      },
      stop,
    };
  stop();
  return "let in"; // (without that there would be no tunnel)
}
