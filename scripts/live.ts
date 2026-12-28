// Measures heatpipe with real machines, which cost money. Run it in a project's folder, with nothing else using heatpipe.
//
//   bun scripts/live.ts cold [--rounds 5]        from asking until a command has run, with no machine there and an image to start from
//   bun scripts/live.ts daemon-dead              how long an idle machine is there once the daemon is gone for good; the check deletes it
//   bun scripts/live.ts gone idle|run|starting   the same with the whole laptop gone, where only the machine itself and the watcher are left
//
// "Gone" means here: every process of heatpipe's on this laptop is ended and the check's timer stopped, until the machine is deleted.
// bench/start.ts and bench/edit-loop.ts measure the everyday case.
import { parseArgs } from "node:util";
import { isCloud, resolveProject } from "../src/laptop/config.ts";
import { openDb } from "../src/laptop/db.ts";
import { digitalOcean } from "../src/laptop/digitalocean.ts";
import { configDir, laptopId, stateRoot } from "../src/laptop/places.ts";
import { whereIs } from "../src/laptop/process.ts";
import { readToken } from "../src/laptop/token.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { rounds: { type: "string", default: "5" } },
});
const [what, how] = positionals;
const { account } = await resolveProject(process.cwd(), configDir());
if (!isCloud(account)) throw new Error("this project's account isn't a cloud");
const db = openDb(stateRoot());
const cloud = digitalOcean((await readToken(account.name))!);
const tag = `heatpipe-${await laptopId()}`;
const heatpipe = (...args: string[]) =>
  Bun.spawn(["heatpipe", ...args], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
const there = async () => (await cloud.list(tag)).map((m) => `${m.name} (${m.status})`);
const seconds = (since: number) => ((performance.now() - since) / 1000).toFixed(1);
const systemctl = (...args: string[]) => Bun.spawnSync(["systemctl", "--user", ...args]);

function endDaemon(): void {
  const d = db.daemon();
  if (d && whereIs(d.pid, d.start) === "running") process.kill(d.pid, "SIGKILL"); // (its ssh ends with it)
}
/** Until the cloud has no machine of this laptop's. */
async function untilGone(limit: number): Promise<void> {
  const start = performance.now();
  for (let before = ""; ; await Bun.sleep(10_000)) {
    const now = (await there().catch((e) => [`(${e.message})`])).join(", ") || "nothing";
    if (now !== before) console.log(`${seconds(start).padStart(7)} s  ${now}`);
    before = now;
    if (now === "nothing") return;
    if (performance.now() - start > limit * 60_000)
      throw new Error(`still there after ${limit} minutes: delete it with heatpipe down`);
  }
}

if (what === "cold") {
  const took: number[] = [];
  for (let i = 0; i < Number(values.rounds); i++) {
    await heatpipe("down", "--force").exited;
    while ((await there()).length > 0) await Bun.sleep(3000);
    const start = performance.now();
    if ((await heatpipe("run", "--timing", "--", "true").exited) !== 0) throw new Error("the command failed");
    took.push((performance.now() - start) / 1000);
    console.log(`round ${i + 1}: ${took.at(-1)!.toFixed(1)} s`);
  }
  const sorted = took.toSorted((a, b) => a - b);
  console.log(`median ${sorted[Math.floor((sorted.length - 1) / 2)]!.toFixed(1)} s`);
  await heatpipe("down", "--force").exited;
} else if (what === "daemon-dead" || (what === "gone" && ["idle", "run", "starting"].includes(how ?? ""))) {
  const hasWatcher = db.watcher(account.name)?.ok === true;
  if (what === "gone" && !hasWatcher) throw new Error("without a watcher nothing would delete it: heatpipe watcher on");
  if (how === "starting") {
    await heatpipe("down", "--force").exited;
    while ((await there()).length > 0) await Bun.sleep(3000);
  }
  const command = heatpipe("run", "--", "sh", "-c", how === "run" ? "echo up; sleep 7200" : "echo up");
  if (how === "starting") await Bun.sleep(20_000);
  else if (how === "run") await command.stdout.getReader().read();
  else await command.exited;
  try {
    if (what === "gone") systemctl("stop", "heatpipe-check.timer");
    command.kill("SIGKILL");
    endDaemon();
    console.log(`gone at ${new Date().toLocaleTimeString()}`);
    await untilGone(90);
  } finally {
    systemctl("start", "heatpipe-check.timer");
    await heatpipe("check").exited; // (so that the record knows it too)
  }
} else throw new Error("see the top of scripts/live.ts");
console.log("left in the cloud:", (await there()).join(", ") || "nothing");
