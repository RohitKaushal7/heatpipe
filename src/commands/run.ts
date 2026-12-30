import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { needMachine } from "../laptop/ask.ts";
import { needsOf, refuseHidden } from "../laptop/base.ts";
import { type Account, allowedOn, isCloud, type Resolved, readSettings, resolveProject } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { anyKey, matchRule } from "../laptop/heavy.ts";
import { endBy, leave } from "../laptop/here.ts";
import { RunnerError } from "../laptop/link.ts";
import type { Route } from "../laptop/messages.ts";
import { keepOutput, sweepOutput } from "../laptop/output.ts";
import { pathRewriter } from "../laptop/paths.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { hooksIn, receiver } from "../laptop/receive.ts";
import { runOn } from "../laptop/run.ts";
import { takeSnapshot } from "../laptop/snapshot.ts";
import { isInBackground, takeTerminal } from "../laptop/terminal.ts";
import { placeAndLanguage } from "../laptop/variables.ts";
import { whereIn } from "../laptop/where.ts";
import { depsKey } from "../shared/deps.ts";
import type { Changes } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";
import { asTyped, FAILED, raise, say, write } from "./common.ts";
import { refuseWhenOff } from "./turn.ts";

export type RunOptions = {
  with: string[];
  out: string[];
  cpus?: number;
  raw: boolean;
  allowLarge: boolean;
  timing: boolean;
  maxMs?: number;
  keep: boolean;
  command: string[];
  /** Nobody typed heatpipe: the command was caught. */
  routed?: Routed;
};
/** What is different for a command that a stand-in caught. */
export type Routed = {
  rule: string;
  key: string;
  /** Why it waits for a machine, or doesn't. */
  why: string;
  /** For how many ms it does. */
  patience: number;
  /** Files in the project that git ignores and it needs. */
  also: string[];
  /** The most to send of those, and of each folder outside. */
  maxSend: number;
  /** Files in the project that git ignores and are wanted back. */
  brings: string[];
  /** Of folders among `out`: which names in them were meant. */
  many: { folder: string; name: RegExp }[];
  /** Throws if it runs on the laptop by now. */
  check(): void;
  /** There is a machine for it. */
  given(): void;
  /** From here on it is there, and nowhere else. False: the machine took nothing after all. */
  sent(is: boolean): void;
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
        `${a} isn't an option of heatpipe ${what}.${what === "run" ? " If it belongs to the command, put -- before the command." : ""}`,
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
  if (o.command.length === 0) raise("No command given. Use: heatpipe run -- <command...>");
  return inFolder(o, false);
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
        say(`heatpipe: lost the connection to the machine. ${what}`);
      }, 1000);
    },
    back() {
      self.away = false;
      clearTimeout(telling);
      if (told) say("heatpipe: reconnected");
      told = false;
    },
    stop: () => clearTimeout(telling),
  };
  return self;
}

/** Runs a command in an exact copy of the folder this was called in. `asShell`: with this terminal handed over to it. */
export async function inFolder(o: RunOptions, asShell: boolean): Promise<number> {
  const start = performance.now();
  const began = Date.now();
  await refuseWhenOff(!asShell);
  const cwd = process.cwd();
  const quit = () => {
    if (!asShell) endBy("SIGINT");
    leave(130);
  };
  process.on("SIGINT", quit); // (until there is a run that a Ctrl-C could be for)
  const [p, settings] = await Promise.all([resolveProject(cwd, configDir()), readSettings(configDir())]);
  if (!settings.keepOutput) await sweepOutput({ stateRoot: stateRoot(), now: began, keep: false });
  let may = [p.account, ...p.others];
  const withs: { dir: string; exclude: string[] }[] = [];
  for (const w of o.with) {
    const dir = await realpath(path.resolve(cwd, w)).catch(() => raise(`--with ${w}: no such folder`));
    const { accounts, exclude } = await allowedOn(may, dir, configDir());
    may = accounts; // (all of it goes to one machine)
    withs.push({ dir, exclude });
  }
  const out = o.out.map((f) => path.resolve(cwd, f));
  const sent = [p.root, ...withs.map((w) => w.dir), "/tmp"];
  const far = out.find((f) => !sent.some((dir) => f === dir || f.startsWith(`${dir}/`)));
  if (far)
    throw new Error(
      `--out ${far}: heatpipe can't copy anything back from there. The path has to be in ${p.root}, in a folder sent with --with, or in /tmp.`,
    );
  const maxBytes = o.allowLarge ? Number.POSITIVE_INFINITY : undefined;
  const took = { snapshot: 0, connect: 0 };
  const timed = async <T>(what: keyof typeof took, work: Promise<T>) => {
    const got = await work;
    took[what] = performance.now() - start;
    return got;
  };
  const { routed } = o;
  const cwdIn = path.relative(p.root, cwd);
  /** What the record knows it by. */
  const ruleOf = () => (p.project.route ? (matchRule(o.command, p.project.route, { cwd: cwdIn })?.rule ?? null) : null);
  const known = routed ?? { rule: asShell ? null : ruleOf(), key: anyKey(o.command, cwdIn, o.cpus) };
  let isQueued = false;
  const longest = (a: Account) => o.maxMs ?? (isCloud(a) ? a.maxRunHours * 3_600_000 : times().maxRun);
  const machine = needMachine({
    account: may[0]!.name,
    others: may.slice(1).map((a) => ({ account: a.name, maxMs: longest(a) })),
    project: { key: p.key, name: p.project.name },
    dir: cwd,
    where: await whereIn(p.root, cwd),
    base: p.project.base !== null,
    maxMs: longest(may[0]!),
    command: asShell ? "heatpipe shell" : asTyped(o.command),
    say: (line) => say(`heatpipe: ${line}`),
    patience: routed?.patience,
    ...(asShell ? { shell: true } : { key: known.key, rule: known.rule, cpus: o.cpus }),
    queued() {
      isQueued = true;
      routed?.given();
    },
    route: () => routeOf(),
  });
  /** For the record. One that was sent by hand says as well how long such a command takes. */
  const routeOf = (): Route | undefined => {
    if (routed) {
      const waited = Math.round(took.connect / 1000);
      const { rule, key, why } = routed;
      if (waited < 3) return { rule, key, because: "ready", reason: "a machine was ready" };
      const reason = isQueued
        ? `it waited ${waited} s for room on the machine`
        : `it waited ${waited} s for a machine: ${why}`;
      return { rule, key, because: "waited", reason };
    }
    return asShell ? undefined : { ...known, because: null, reason: null, cpus: o.cpus };
  };
  const opening = timed("connect", machine.first());
  opening.then(routed?.given, () => {}); // (the snapshot's complaint comes first when both have one)
  const snapshots = await timed(
    "snapshot",
    Promise.all([
      takeSnapshot(cwd, {
        stateRoot: stateRoot(),
        exclude: p.project.exclude,
        mainRef: `refs/remotes/origin/${p.project.branch}`,
        also: routed?.also,
        maxBytes,
      }),
      ...withs.map((w) =>
        takeSnapshot(w.dir, {
          ...{ stateRoot: stateRoot(), exclude: w.exclude, plain: true },
          maxBytes: routed?.maxSend ?? maxBytes,
        }),
      ),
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

  let kept: ReturnType<typeof keepOutput> | null = null;
  let started = false;
  try {
    await opening;
    routed?.check();
    const spec = p.project.base;
    await refuseHidden(snapshot!.ctx, snapshot!.tree, spec, { name: p.project.name, root: snapshot!.root });
    const needs = await needsOf(snapshot!.ctx, snapshot!.tree, p.project.tools);
    const rewrite = [1, 2].map(() => (o.raw || asShell ? null : pathRewriter(`/w/${p.project.name}`, snapshot!.root)));
    const streams = [process.stdout, process.stderr];
    const db = openDb(stateRoot());
    const { wrote } = db;
    try {
      db.ranIn(p.key, p); // (for heatpipe status. The disk may be full, and that is no reason not to run)
    } catch {}
    const within = snapshots.map((s) => s.root);
    const only = new Map<string, RegExp[]>();
    for (const { folder, name } of routed?.many ?? []) only.set(folder, [...(only.get(folder) ?? []), name]);
    const back = receiver(
      out,
      snapshots,
      began,
      routed
        ? {
            ...{ wrote, within, packages: spec?.packages, brings: routed.brings, starts: await hooksIn(p.root) },
            only,
            maxBytes: MAX_BACK,
          }
        : { wrote },
    );
    const env = {
      ...placeAndLanguage(process.env),
      ...Object.fromEntries(p.project.env.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]]))),
    };
    if (process.stdout.isTTY)
      Object.assign(env, {
        TERM: process.env.TERM ?? "xterm-256color",
        ...(env.NO_COLOR || env.FORCE_COLOR ? {} : { FORCE_COLOR: "1" }),
      });
    let returning = false;
    let first = 0;
    const link = losses(
      asShell
        ? "The shell is still open. Press Ctrl-C to end it."
        : "The command is still running there. Waiting to reconnect.",
    );
    const stop = async (code: number) => {
      await Promise.all([back.drop(), kept?.end()]);
      if (!asShell) endBy(code === 130 ? "SIGINT" : "SIGTERM");
      leave(code);
    };
    // Not before the machine is there: until then Ctrl-C is to end this in the usual way.
    const terminal = asShell ? takeTerminal() : null;
    const job = runOn(
      {
        ...machine,
        first() {
          if (first++ === 0) return opening;
          routed?.sent(false); // (the machine was about to go, and has taken nothing)
          return machine.first();
        },
        get account() {
          return machine.account;
        },
        async sending(id) {
          routed?.check();
          routed?.sent(true);
          await machine.sending(id);
        },
      },
      {
        maxMs: longest(may.find((a) => a.name === machine.account) ?? may[0]!),
        snapshot: snapshot!,
        withs: others,
        argv: o.command,
        env,
        cpus: o.cpus,
        out,
        folders: await foldersOf([cwd, ...out, ...out.map((f) => path.dirname(f))]),
        spec,
        depsKey: spec && (await depsKey(snapshot!.ctx, snapshot!.tree, spec.deps, needs.tools)),
        ...needs,
        maxBytes,
        maxAlso: routed?.maxSend,
        changes: routed && { brings: routed.brings, maxBytes: MAX_BACK },
        tty: terminal?.size() ?? null,
        keep: o.keep,
      },
      {
        out(n, bytes) {
          const text = rewrite[n - 1]?.push(bytes) ?? bytes;
          kept?.push(text);
          return write(streams[n - 1]!, text);
        },
        log: (line) => say(`heatpipe: ${line}`),
        async file(f) {
          returning = true;
          if (f.kind !== "missing") await back.put(f);
          else if (!routed) say(`heatpipe: ${f.path} didn't exist when the command ended`);
        },
        changes: (c) => tellChanges(c, p),
        stdin: terminal
          ? terminal.typed(
              () => started && !link.away,
              () => void stop(130),
            )
          : routed || isInBackground()
            ? null // (one that was given something to read isn't routed; in the background, reading the terminal would stop it)
            : Bun.stdin.stream(),
        started() {
          started = true;
        },
        lost: link.lost,
        back: link.back,
      },
    );
    if (settings.keepOutput && !asShell) kept = keepOutput(job.id, { stateRoot: stateRoot() });
    terminal?.onResize(job.resize);
    // The first Ctrl-C is the command's, to end in its own way. When it has ended and only results are on their way, or when it
    // is asked again and again, heatpipe stops itself, which takes whatever still runs with it.
    let presses = 0;
    process.off("SIGINT", quit);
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
    let timeUp: RunnerError | null = null;
    const end = await job.done
      .catch((e) => {
        if (!(e instanceof RunnerError && e.ran)) throw e;
        timeUp = e;
        return null;
      })
      .finally(() => {
        link.stop();
        terminal?.restore();
        return back.drop();
      });
    const code = end?.code ?? FAILED;
    const rest = rewrite.map((r) => r?.end() ?? new Uint8Array());
    for (const text of rest) kept?.push(text);
    await machine.ended(job.id, code, end ?? undefined).catch(() => {}); // (a note, and the command has ended)
    // (all that comes from there is an exit code, also for a command that ended by the signal it was sent)
    if (code === 130 && presses > 0) endBy("SIGINT");
    if (code === 143 && asked) endBy("SIGTERM");
    for (const [i, text] of rest.entries()) await write(streams[i]!, text);
    for (const n of back.notes.slice(0, 10)) say(`heatpipe: ${n}`);
    if (back.notes.length > 10) say(`heatpipe: and ${back.notes.length - 10} more files like that`);
    if (back.failed.length > 0)
      say(`heatpipe: these files came back but couldn't be written on your laptop: ${listed(back.failed)}`);
    if (o.timing && end) {
      const { pack, wait, apply, verify, command } = end.ms;
      const parts = {
        ...{ ...took, pack, wait, apply, verify, command },
        total: performance.now() - start,
      };
      say(
        `heatpipe: ${Object.entries(parts)
          .map(([k, v]) => `${k} ${Math.round(v)} ms`)
          .join(", ")}`,
      );
    }
    if (o.keep && code !== 0)
      say(`heatpipe: its folder is kept for an hour. To open it: heatpipe shell --run ${job.id}`);
    if (timeUp) throw timeUp;
    return code === 0 && back.failed.length > 0 ? FAILED : code;
  } catch (e) {
    if (e instanceof RunnerError && e.code === "tools" && p.project.file && !routed)
      throw new Error(`${e.message}\nYou can change what this project needs in ${p.project.file}.`);
    throw e;
  } finally {
    process.off("SIGINT", quit);
    if (started) await kept?.end();
    machine.close();
  }
}

/** What a run brings back unasked, at most. */
const MAX_BACK = 50_000_000;
const listed = (files: string[]) =>
  files.length > 10 ? `${files.slice(0, 10).join(", ")} and ${files.length - 10} more` : files.join(", ");

/** Those of them that are here, though git may not know of them: they are ignored, or empty. */
async function foldersOf(all: string[]): Promise<string[]> {
  const is = (dir: string) =>
    stat(dir).then(
      (s) => s.isDirectory(),
      () => false,
    );
  const found = await Promise.all([...new Set(all)].map(async (dir) => ((await is(dir)) ? [dir] : [])));
  return found.flat();
}

/** What a routed command wrote or deleted there and isn't so here. */
async function tellChanges(c: Changes, p: Resolved): Promise<void> {
  const short = (file: string) => (file.startsWith(`${p.root}/`) ? file.slice(p.root.length + 1) : file);
  const because = (why: Changes["left"][number]["why"]) => c.left.filter((l) => l.why === why);
  const names = (why: Changes["left"][number]["why"]) => because(why).map((l) => short(l.path));
  const brings = `brings in the [route] section of ${p.project.file}`;
  if (c.deleted.length > 0)
    say(`heatpipe: deleted on the machine, but kept on your laptop: ${listed(c.deleted.map(short))}`);
  const starters = names("starts something");
  if (starters.length > 0)
    say(
      `heatpipe: not copied back, because files like this can run code on their own: ${listed(starters)}. To get them, list them under ${brings}`,
    );
  const secrets = names("secret");
  if (secrets.length > 0)
    say(
      `heatpipe: not copied back, because it looks like a secret: ${listed(secrets)}. To get it, list it under ${brings}`,
    );
  for (const l of because("too large"))
    say(
      `heatpipe: the command wrote ${Math.round(l.bytes! / 1e6)} MB, which is too much to copy back automatically, so it stayed on the machine. The largest file is ${short(l.path)}. To get files back, name them with heatpipe run --out`,
    );
  const ignored = names("ignored").filter((f) => !NOBODY_MISSES.test(f));
  if (ignored.length > 0)
    say(`heatpipe: not copied back, because git ignores it: ${listed(ignored)}. To get it, list it under ${brings}`);
}
/** Caches that tools leave behind. */
const NOBODY_MISSES =
  /(^|\/)(\.cache|\.turbo|\.eslintcache|\.parcel-cache|\.vite|\.swc|__pycache__|\.(pytest|mypy|ruff)_cache)(\/|$)|\.(tsbuildinfo|pyc)$/;

/** Once per list: agents run this hundreds of times a day. */
export async function nameOnce(key: string, files: string[], tell: (some: string) => void): Promise<void> {
  if (files.length === 0) return;
  const mark = path.join(stateRoot(), "named", `${key}.${Bun.hash(files.join("\0")).toString(16)}`);
  if (await Bun.file(mark).exists()) return;
  tell(listed(files));
  try {
    await mkdir(path.dirname(mark), { recursive: true });
    await Bun.write(mark, "");
  } catch {} // (then it is said again)
}
const nameLeftOut = (key: string, files: string[]) =>
  nameOnce(key, files, (some) => {
    say(
      `heatpipe: not sent: ${some} (possible secrets, separate git repos, names that aren't UTF-8, or files excluded in the project's configuration)`,
    );
  });
