import type { RunRow } from "../laptop/db.ts";
import type { Status } from "../laptop/messages.ts";
import { isOff } from "../laptop/stand-ins.ts";
import { brokenBase, watcherTrouble } from "../status/needs.ts";
import { projectName } from "../status/past.ts";
import { clean, cut, memory } from "../status/sheet.ts";
import { UsageError } from "./common.ts";
import { askOnce } from "./down.ts";
import { shellCommand } from "./shell.ts";

const span = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};
/** What was typed, on one line. */
const typed = (command: string) => cut(clean(command), 200);
/** Its project, and the folder in it if that isn't the root. */
const project = (r: Pick<RunRow, "project" | "folder">) =>
  `${projectName(r.project)}${r.folder ? ` in ${clean(r.folder)}` : ""}`;

/** Whether a page can be shown here, and somebody is there to see it. */
function hasRoom(): boolean {
  const { stdin, stdout, env } = process;
  const isPlain = Boolean(env.NO_COLOR) || env.TERM === "dumb" || !env.TERM;
  return stdin.isTTY && stdout.isTTY && !isPlain && stdout.columns >= 80 && stdout.rows >= 24;
}

export async function statusCommand(args: string[]): Promise<number> {
  if (args.length > 1 || args.some((a) => a !== "--json" && a !== "--follow"))
    throw new UsageError("heatpipe status [--json | --follow]");
  if (args[0] === "--follow") return (await import("../status/follow.ts")).followHere();
  if (args.length === 0 && hasRoom()) {
    // Loaded by this alone: every other command would start later for it.
    const { openPage } = await import("../status/page.ts");
    const end = await openPage();
    return typeof end === "number" ? end : shellCommand(["--run", end.shell]);
  }
  const got = await askOnce({ t: "status" });
  if (got.t !== "status") throw new Error("heatpipe's daemon gave an unexpected answer");
  process.stdout.write(
    args.length > 0 ? `${JSON.stringify(got.status, null, 2)}\n` : statusText(got.status, Date.now(), await isOff()),
  );
  return 0;
}

/** The same for a pipe, an agent, or a terminal without room for a page. */
export function statusText(s: Status, now: number, isTurnedOff = false): string {
  const lines: string[] = isTurnedOff
    ? ["heatpipe is off: commands run on your laptop. Turn it on with heatpipe on", ""]
    : [];
  for (const a of s.accounts) {
    if ("error" in a) {
      lines.push(`${a.account}: ${a.error}`);
      continue;
    }
    lines.push(`${a.account}: $${a.spent.toFixed(2)} of $${a.limit} this month`);
    const saved = a.image && `saved image: ${(a.image.bytes / 1e9).toFixed(1)} GB, ${span(now - a.image.madeAt)} old`;
    if (a.machines.length === 0) lines.push("  no machine");
    for (const m of a.machines) {
      const goes = m.goesAt === null ? "" : `, goes in ${span(m.goesAt - now)}`;
      lines.push(`  ${m.name}  ${m.size}${m.extra ? ", extra" : ""}, for ${span(now - m.madeAt)}, ${m.why}${goes}`);
    }
    if (saved) lines.push(`  ${saved}`);
    const trouble = watcherTrouble(a);
    if (trouble) lines.push(`  ! ${trouble}`);
    else
      lines.push(
        a.watcher
          ? "  watcher: on"
          : a.stopsItself
            ? "  no watcher needed: if the laptop goes to sleep, a machine there stops itself"
            : "  no watcher: if the laptop goes to sleep, a machine may stay on until it wakes up (add one with heatpipe watcher on)",
      );
    for (const n of a.needsYou) lines.push(`  ! ${n}`);
  }
  for (const h of s.hands) lines.push(`${h.name.replace(/^host:/, "")}: ${h.up ? "connected" : "can't be reached"}`);
  for (const b of s.broken) lines.push(`! ${brokenBase(b)}`);
  if (s.accounts.length + s.hands.length + s.broken.length === 0)
    lines.push("no account is set up, or nothing has run yet");
  if (s.kept.length > 0) lines.push("", "folder kept");
  for (const k of s.kept) lines.push(`  heatpipe shell --run ${k.id}  (${typed(k.command)}, ${span(k.for)} ago)`);
  if (s.running.length > 0) lines.push("", "running");
  const limit = (r: { cpus?: number | null }) => (r.cpus ? `, --cpus ${r.cpus}` : "");
  for (const r of s.running)
    lines.push(`  ${r.id}  ${typed(r.command)}  (${project(r)}, ${span(now - r.at)}${limit(r)})`);
  const queue = (s.waiting ?? []).flatMap((w) => (w.room ? [{ ...w, room: w.room }] : []));
  if (queue.length > 0) lines.push("", "waiting for room");
  for (const { room, ...w } of queue.toSorted((a, b) => a.room.nth - b.room.nth)) {
    const why = { memory: "waits for memory", cpus: "waits for CPUs", turn: "waits for its turn" }[room.lacks];
    const starts = room.ms === null ? "" : `, starts in about ${span(room.ms)}`;
    lines.push(`  ${typed(w.command)}  (${project(w)}, needs ${memory(room.needs)}, ${why}${starts}${limit(w)})`);
  }
  const ended = s.last.filter((r) => r.endedAt !== null);
  if (ended.length > 0) lines.push("", "last");
  for (const r of ended)
    lines.push(
      `  ${r.id}  ${typed(r.command)}  (${project(r)}, ${span(r.endedAt! - r.at)}, ${r.code === null ? "stopped" : `exit ${r.code}`}${limit(r)})`,
    );
  return `${lines.join("\n")}\n`;
}
