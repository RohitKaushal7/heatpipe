import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { needMachine } from "../laptop/ask.ts";
import { needsOf } from "../laptop/base.ts";
import { allowedOn, isCloud, resolveProject } from "../laptop/config.ts";
import { type ProjectLink, RunnerError } from "../laptop/link.ts";
import { pathRewriter } from "../laptop/paths.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { receiver } from "../laptop/receive.ts";
import { runOn } from "../laptop/run.ts";
import { takeSnapshot } from "../laptop/snapshot.ts";
import type { takeTerminal } from "../laptop/terminal.ts";
import { depsKey } from "../shared/deps.ts";
import { times } from "../shared/times.ts";
import { ensureBase } from "./base.ts";
import { raise, say, write } from "./common.ts";

export type RunOptions = {
  with: string[];
  out: string[];
  cpus?: number;
  raw: boolean;
  allowLarge: boolean;
  timing: boolean;
  host?: string;
  maxMs?: number;
  keep: boolean;
  command: string[];
};

/** `what` is the subcommand the options are for. */
export function parseRun(args: string[], what = "run"): RunOptions {
  const o: RunOptions = { with: [], out: [], raw: false, allowLarge: false, timing: false, keep: false, command: [] };
  let i = 0;
  const value = (flag: string) => args[++i] ?? raise(`${flag} needs a value`);
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (!a.startsWith("-")) break;
    if (a === "--with") o.with.push(value(a));
    else if (a === "--out") o.out.push(value(a));
    else if (a === "--host") o.host = value(a);
    else if (a === "--keep" && what === "run") o.keep = true;
    else if (a === "--max") o.maxMs = parseMax(value(a));
    else if (a === "--raw") o.raw = true;
    else if (a === "--allow-large") o.allowLarge = true;
    else if (a === "--timing") o.timing = true;
    else if (a === "--cpus") {
      o.cpus = Number(value(a));
      if (!Number.isInteger(o.cpus) || o.cpus < 1) raise("--cpus needs a whole number");
    } else
      raise(
        `${a} isn't an option of heatpipe ${what}.${what === "run" ? " Put -- before the command if it is the command's." : ""}`,
      );
  }
  o.command = args.slice(i);
  return o;
}

/** "12h" or "90m". Up to 22 hours: a machine takes new runs like that for an hour, and doesn't get older than a day. */
function parseMax(text: string): number {
  const [, n, unit] = text.match(/^(\d+(?:\.\d+)?)(h|m)$/) ?? [];
  const ms = Number(n) * (unit === "h" ? 3_600_000 : 60_000);
  if (!(ms > 0 && ms <= times().oldAge - times().young)) raise('--max needs a time like "12h" or "90m", at most 22h');
  return ms;
}

export async function runCommand(args: string[]): Promise<number> {
  const o = parseRun(args);
  if (o.command.length === 0) raise("What should it run? heatpipe run -- <command...>");
  return inFolder(o, null);
}

/** What a command has to say when the machine is away. A second or less is nobody's concern. */
export function losses(what: string) {
  let telling: Timer | undefined;
  let told = false;
  const self = {
    away: false,
    lost() {
      self.away = true;
      telling = setTimeout(() => {
        told = true;
        say(`heatpipe: the connection to the machine is gone. ${what}`);
      }, 1000);
    },
    back() {
      self.away = false;
      clearTimeout(telling);
      if (told) say("heatpipe: connected again");
      told = false;
    },
    stop: () => clearTimeout(telling),
  };
  return self;
}

/** Runs a command in an exact copy of the folder this was called in. */
export async function inFolder(o: RunOptions, terminal: ReturnType<typeof takeTerminal> | null): Promise<number> {
  const start = performance.now();
  const began = Date.now();
  const cwd = process.cwd();
  const p = await resolveProject(cwd, configDir());
  const withs = await Promise.all(
    o.with.map(async (w) => {
      const dir = await realpath(path.resolve(cwd, w)).catch(() => raise(`--with ${w}: there is no such folder`));
      return { dir, exclude: await allowedOn(p.account, dir, configDir()) };
    }),
  );
  const maxBytes = o.allowLarge ? Number.POSITIVE_INFINITY : undefined;
  const took = { snapshot: 0, connect: 0 };
  const timed = async <T>(what: keyof typeof took, work: Promise<T>) => {
    const got = await work;
    took[what] = performance.now() - start;
    return got;
  };
  const maxMs = o.maxMs ?? (isCloud(p.account) ? p.account.maxRunHours * 3_600_000 : times().maxRun);
  const machine = needMachine({
    account: p.account.name,
    host: o.host,
    project: { key: p.key, name: p.project.name },
    dir: cwd,
    maxMs,
    command: terminal ? "heatpipe shell" : o.command.join(" ").slice(0, 200),
    say: (line) => say(`heatpipe: ${line}`),
  });
  // A project's first run on a machine has its base built, and then a connection that knows of it.
  const connect = async (): Promise<ProjectLink> => {
    const link = await machine.first();
    if (!(await ensureBase(link, cwd, p))) return link;
    link.close();
    return machine.first();
  };
  const opening = timed("connect", connect());
  opening.catch(() => {}); // (the snapshot's complaint comes first when both have one)
  const snapshots = await timed(
    "snapshot",
    Promise.all([
      takeSnapshot(cwd, {
        stateRoot: stateRoot(),
        exclude: p.project.exclude,
        mainRef: `refs/remotes/origin/${p.project.branch}`,
        maxBytes,
      }),
      ...withs.map((w) => takeSnapshot(w.dir, { stateRoot: stateRoot(), exclude: w.exclude, plain: true, maxBytes })),
    ]),
  ).catch(async (e) => {
    await opening.catch(() => {});
    machine.close();
    throw e;
  });
  const [snapshot, ...others] = snapshots;
  await nameLeftOut(
    p.key,
    snapshots.flatMap((s) => s.leftOut),
  );

  try {
    await opening;
    const spec = p.project.base;
    const needs = await needsOf(snapshot!.ctx, snapshot!.tree, p.project.tools);
    const rewrite = [1, 2].map(() => (o.raw || terminal ? null : pathRewriter(`/w/${p.project.name}`, snapshot!.root)));
    const streams = [process.stdout, process.stderr];
    const out = o.out.map((f) => path.resolve(cwd, f));
    const back = receiver(out, snapshots, began);
    const env = Object.fromEntries(
      p.project.env.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])),
    );
    if (process.stdout.isTTY) Object.assign(env, { TERM: process.env.TERM ?? "xterm-256color", FORCE_COLOR: "1" });
    let returning = false;
    let first = 0;
    const link = losses(
      terminal ? "The shell is still there. Ctrl-C ends it." : "The command goes on there, and this waits for it.",
    );
    const stop = async (code: number) => {
      await back.drop();
      process.exit(code);
    };
    const job = runOn(
      { ...machine, first: () => (first++ === 0 ? opening : connect()) },
      {
        maxMs,
        snapshot: snapshot!,
        withs: others,
        argv: o.command,
        env,
        cpus: o.cpus,
        out,
        spec,
        depsKey: spec && (await depsKey(snapshot!.ctx, snapshot!.tree, spec.deps, needs.tools)),
        ...needs,
        maxBytes,
        tty: terminal?.size() ?? null,
        keep: o.keep,
      },
      {
        out: (n, bytes) => write(streams[n - 1]!, rewrite[n - 1]?.push(bytes) ?? bytes),
        log: (line) => say(`heatpipe: ${line}`),
        async file(f) {
          returning = true;
          if (f.kind === "missing") say(`heatpipe: ${f.path} wasn't there when the command ended`);
          else await back.put(f);
        },
        stdin: terminal
          ? terminal.typed(
              () => link.away,
              () => void stop(130),
            )
          : Bun.stdin.stream(),
        lost: link.lost,
        back: link.back,
      },
    );
    terminal?.onResize(job.resize);
    // The first Ctrl-C is the command's, to end in its own way. When it has ended and only results are on their way, or when it
    // is asked again and again, heatpipe stops itself, which takes whatever still runs with it.
    let presses = 0;
    process.on("SIGINT", () => {
      if (returning || link.away || ++presses > 2) void stop(130);
      else job.signal(presses === 1 ? "SIGINT" : "SIGTERM");
    });
    let asked = false;
    process.on("SIGTERM", () => {
      if (returning || link.away || asked || terminal) void stop(143);
      asked = true;
      job.signal("SIGTERM");
    });
    const { code, ms } = await job.done.finally(() => {
      link.stop();
      terminal?.restore();
      return back.drop();
    });
    await machine.ended(job.id, code);
    for (const [i, r] of rewrite.entries()) await write(streams[i]!, r?.end() ?? new Uint8Array());
    for (const n of back.notes) say(`heatpipe: ${n}`);
    if (o.timing) {
      const parts = {
        ...took,
        pack: ms.pack,
        wait: ms.wait,
        apply: ms.apply,
        verify: ms.verify,
        command: ms.command,
        total: performance.now() - start,
      };
      say(
        `heatpipe: ${Object.entries(parts)
          .map(([k, v]) => `${k} ${Math.round(v)} ms`)
          .join(", ")}`,
      );
    }
    if (o.keep && code !== 0) say(`heatpipe: its folder is held for an hour. To look: heatpipe shell --run ${job.id}`);
    return code;
  } catch (e) {
    if (e instanceof RunnerError && e.code === "tools" && p.project.file)
      throw new Error(`${e.message}\nWhat this project needs is set in ${p.project.file}.`);
    throw e;
  } finally {
    machine.close();
  }
}

/** Once per list: agents run this hundreds of times a day. */
async function nameLeftOut(key: string, files: string[]): Promise<void> {
  if (files.length === 0) return;
  const mark = path.join(stateRoot(), "named", `${key}.${Bun.hash(files.join("\0")).toString(16)}`);
  if (await Bun.file(mark).exists()) return;
  const some = files.length > 10 ? `${files.slice(0, 10).join(", ")} and ${files.length - 10} more` : files.join(", ");
  say(`heatpipe: not sent: ${some} (likely secrets, git repos of their own, or excluded by the project's config)`);
  await mkdir(path.dirname(mark), { recursive: true });
  await Bun.write(mark, "");
}
