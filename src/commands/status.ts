import type { RunRow } from "../laptop/db.ts";
import { UsageError } from "./common.ts";
import { askOnce } from "./down.ts";

const span = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};
const project = (r: RunRow) => r.project.replace(/-[0-9a-f]{8}$/, "");

export async function statusCommand(args: string[]): Promise<number> {
  if (args.some((a) => a !== "--json")) throw new UsageError("heatpipe status [--json]");
  const got = await askOnce({ t: "status" });
  if (got.t !== "status") throw new Error("heatpipe's daemon gave no answer that makes sense");
  const s = got.status;
  if (args.length > 0) {
    process.stdout.write(`${JSON.stringify(s, null, 2)}\n`);
    return 0;
  }
  const now = Date.now();
  const lines: string[] = [];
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
      lines.push(`  ${m.name}  ${m.size}, for ${span(now - m.madeAt)}, ${m.why}${goes}`);
    }
    if (saved) lines.push(`  ${saved}`);
    const w = a.watcher;
    if (w?.ok === false) lines.push(`  ! the watcher doesn't work: ${w.message}`);
    else
      lines.push(
        w
          ? "  watcher: on"
          : "  no watcher: a machine that a closed laptop leaves goes when it is back (heatpipe watcher on)",
      );
    for (const n of a.needsYou) lines.push(`  ! ${n}`);
  }
  for (const h of s.hands) lines.push(`${h.name.replace(/^host:/, "")}: ${h.up ? "connected" : "can't be reached"}`);
  const last = (text: string) => text.trim().split("\n").at(-1)!;
  for (const b of s.broken)
    lines.push(
      `! the base of ${b.project.replace(/-[0-9a-f]{8}$/, "")} can't be built, so an older one or none is used: ${last(b.error)}`,
    );
  if (lines.length === 0) lines.push("no account is set up, or nothing has run yet");
  if (s.kept.length > 0) lines.push("", "held for a look");
  for (const k of s.kept) lines.push(`  heatpipe shell --run ${k.id}  (${k.command}, ${span(k.for)} ago)`);
  if (s.running.length > 0) lines.push("", "running");
  for (const r of s.running) lines.push(`  ${r.id}  ${r.command}  (${project(r)}, ${span(now - r.at)})`);
  const ended = s.last.filter((r) => r.endedAt !== null);
  if (ended.length > 0) lines.push("", "last");
  for (const r of ended)
    lines.push(
      `  ${r.id}  ${r.command}  (${project(r)}, ${span(r.endedAt! - r.at)}, ${r.code === null ? "stopped" : `exit ${r.code}`})`,
    );
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}
