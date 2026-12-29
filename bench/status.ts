// What an open `heatpipe status` costs: until the first picture, processor and memory, with machines that work and with none.
//   bun bench/status.ts [program]      dist/heatpipe unless said otherwise
// It is the built program in a terminal of 123 by 38, with a made-up daemon and record in a folder of their own.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb } from "../src/laptop/db.ts";
import type { FromDaemon, ToDaemon } from "../src/laptop/messages.ts";
import type { MachineEntry } from "../src/laptop/rules.ts";
import { serveWires } from "../src/shared/wire.ts";
import { type Box, FLEETS, pastOf, statusOf } from "../test/fleet.ts";

const program = path.resolve(process.argv[2] ?? "dist/heatpipe");
const SECONDS = 8;
const [WARM, IDLE] = [FLEETS.three, [] as Box[]];

/** In hundredths of a second, and in kB. */
function used(pid: number): { cpu: number; memory: number } {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const memory = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]);
  return { cpu: Number(f[11]) + Number(f[12]), memory };
}

async function measure(name: string, boxes: Box[], keys: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "heatpipe-bench-"));
  const env = {
    HEATPIPE_STATE: dir,
    HEATPIPE_CONFIG: dir,
    HEATPIPE_SOCKETS: path.join(dir, "s"),
    HEATPIPE_KEYCHAIN: "off",
  };
  Object.assign(process.env, env);
  const start = Date.now();
  const db = openDb(dir);
  const past = pastOf(boxes, start);
  for (const m of past.machines) {
    const { goneAt, why, readyAt, from, cpus, memory, ...rest } = m;
    const more = { tag: "", id: "1", address: null, hostKey: "", region: "", state: "up", heard: null, savingAt: null };
    const known = { readyAt: readyAt ?? undefined, from: from ?? undefined, cpus: cpus!, memory: memory! };
    db.addMachine({ ...rest, ...more, ...known, image: null, matchedAt: null, refused: null } as MachineEntry);
    if (goneAt !== null) db.dropMachine(m.name, why ?? "idle", goneAt);
  }
  for (const r of past.runs) {
    db.startRun(r);
    if (r.endedAt !== null)
      db.endRun(r.id, { code: r.code, at: r.endedAt, cpuMs: r.cpuMs ?? undefined, ram: r.ram ?? undefined });
  }
  const { daemonSocket } = await import("../src/laptop/daemon.ts");
  const older = () => {
    const by = Date.now() - start;
    return boxes.map((b) => ({ ...b, ago: b.ago + by, runs: b.runs?.map((r) => ({ ...r, ago: r.ago + by })) }));
  };
  const daemon = serveWires<ToDaemon, FromDaemon>(daemonSocket(), async (wire) => {
    await wire.send({ t: "hello", pid: process.pid });
    for await (const { msg } of wire.frames())
      if (msg.t === "status") await wire.send({ t: "status", status: statusOf(older(), Date.now()) });
  });
  await daemon.ready;

  const asked = performance.now();
  let first = 0;
  const proc = Bun.spawn([program, "status"], {
    env: { ...process.env, TERM: "xterm-256color", NO_COLOR: "" } as Record<string, string>,
    terminal: {
      ...{ cols: 123, rows: 38 },
      data(_, bytes) {
        if (!first && Buffer.from(bytes).includes("History")) first = performance.now() - asked;
      },
    },
  });
  await Bun.sleep(1500);
  proc.terminal!.write(keys);
  await Bun.sleep(1500); // (once it has opened)
  const [before, from] = [used(proc.pid), performance.now()];
  await Bun.sleep(SECONDS * 1000);
  const after = used(proc.pid);
  const cpu = (after.cpu - before.cpu) / ((performance.now() - from) / 1000);
  proc.terminal!.write("q");
  if ((await proc.exited) !== 0) throw new Error("it didn't end as it should");
  daemon.stop();
  await rm(dir, { recursive: true });
  return {
    what: name,
    "first picture, ms": Math.round(first),
    "% of one core": Number(cpu.toFixed(1)),
    "memory, MB": Math.round(after.memory / 1024),
  };
}

const all = [
  await measure("Now, three machines at work", WARM, "1"),
  await measure("Now, no machine", IDLE, "1"),
  await measure("Machines", WARM, "2"),
  await measure("History, 30 days", WARM, "3r"),
  await measure("Settings", WARM, "4"),
];
console.table(all);
process.exit(0);
