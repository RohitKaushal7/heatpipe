#!/usr/bin/env bun
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { requestBase } from "./laptop/base.ts";
import { allowedOn, type Resolved, resolveProject } from "./laptop/config.ts";
import { openProject, type ProjectLink } from "./laptop/link.ts";
import { pathRewriter } from "./laptop/paths.ts";
import { configDir, socketDir, stateRoot } from "./laptop/places.ts";
import { receiver } from "./laptop/receive.ts";
import { runOn } from "./laptop/run.ts";
import { takeSnapshot } from "./laptop/snapshot.ts";
import { installRunner, openTunnel } from "./laptop/tunnel.ts";
import { depsKey } from "./shared/deps.ts";
import { git } from "./shared/git.ts";
import { run } from "./shared/proc.ts";
import { times } from "./shared/times.ts";

const HELP = `heatpipe runs a command on a cloud machine, in an exact copy of the folder you're in.

  heatpipe run [options] -- <command...>
      --with PATH      send another folder too; it is at the same path there (can be repeated)
      --out PATH       bring this file or folder back afterwards (can be repeated)
      --cpus N         give the command N CPUs
      --raw            leave the machine's own paths in the output
      --allow-large    send more than 50 MB
      --timing         say where the time went
      --host HOST      another machine than the account's

  heatpipe base build [--host HOST]
      pack the project's main branch, packages and caches on the machine

The exit code is the command's own, or 125 when heatpipe couldn't run it.`;

/** heatpipe's own failure, told apart from the command's as Docker does. */
const FAILED = 125;
class UsageError extends Error {}

const say = (line: string) => process.stderr.write(`${line}\n`);

type RunOptions = {
  with: string[];
  out: string[];
  cpus?: number;
  raw: boolean;
  allowLarge: boolean;
  timing: boolean;
  host?: string;
  command: string[];
};

function parseRun(args: string[]): RunOptions {
  const o: RunOptions = { with: [], out: [], raw: false, allowLarge: false, timing: false, command: [] };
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
    else if (a === "--raw") o.raw = true;
    else if (a === "--allow-large") o.allowLarge = true;
    else if (a === "--timing") o.timing = true;
    else if (a === "--cpus") {
      o.cpus = Number(value(a));
      if (!Number.isInteger(o.cpus) || o.cpus < 1) raise("--cpus needs a whole number");
    } else raise(`${a} isn't an option of heatpipe run. Put -- before the command if it is the command's.`);
  }
  o.command = args.slice(i);
  if (o.command.length === 0) raise("What should it run? heatpipe run -- <command...>");
  return o;
}
function raise(message: string): never {
  throw new UsageError(message);
}

/** Writes to our own stdout or stderr, and waits while whoever reads it is behind. */
async function write(to: NodeJS.WriteStream, bytes: Uint8Array): Promise<void> {
  if (bytes.length > 0 && !to.write(bytes)) await new Promise<void>((done) => to.once("drain", done));
}

async function open(p: Resolved, host?: string): Promise<ProjectLink> {
  const to = { host: host ?? p.account.host, sshConfig: p.account.sshConfig };
  await installRunner(to);
  const tunnel = await openTunnel(to, path.join(socketDir(), `t-${process.pid}`));
  const link = await openProject(tunnel.socket, { key: p.key, name: p.project.name });
  return {
    ...link,
    close() {
      link.close();
      void Bun.sleep(100).then(tunnel.close);
    },
  };
}

async function runCommand(args: string[]): Promise<number> {
  const o = parseRun(args);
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
  const opening = timed("connect", open(p, o.host));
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
    await opening.then((c) => c.close()).catch(() => {});
    throw e;
  });
  const [snapshot, ...others] = snapshots;
  await nameLeftOut(
    p.key,
    snapshots.flatMap((s) => s.leftOut),
  );

  const c = await opening;
  try {
    const spec = p.project.base;
    const rewrite = [1, 2].map(() => (o.raw ? null : pathRewriter(`/w/${p.project.name}`, snapshot!.root)));
    const streams = [process.stdout, process.stderr];
    const out = o.out.map((f) => path.resolve(cwd, f));
    const back = receiver(out, snapshots, began);
    const env = Object.fromEntries(
      p.project.env.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])),
    );
    if (process.stdout.isTTY) Object.assign(env, { TERM: process.env.TERM ?? "xterm-256color", FORCE_COLOR: "1" });
    let returning = false;
    const job = runOn(
      async () => c,
      {
        maxMs: times().maxRun,
        snapshot: snapshot!,
        withs: others,
        argv: o.command,
        env,
        cpus: o.cpus,
        out,
        spec,
        depsKey: spec && (await depsKey(snapshot!.ctx, snapshot!.tree, spec.deps)),
        maxBytes,
      },
      {
        out: (n, bytes) => write(streams[n - 1]!, rewrite[n - 1]?.push(bytes) ?? bytes),
        log: (line) => say(`heatpipe: ${line}`),
        async file(f) {
          returning = true;
          if (f.kind === "missing") say(`heatpipe: ${f.path} wasn't there when the command ended`);
          else await back.put(f);
        },
        stdin: Bun.stdin.stream(),
      },
    );
    // The first Ctrl-C is the command's, to end in its own way. When it has ended and only results are on their way, or when it
    // is asked again and again, heatpipe stops itself, which takes whatever still runs with it.
    let presses = 0;
    const stop = async (code: number) => {
      await back.drop();
      process.exit(code);
    };
    process.on("SIGINT", () => {
      if (returning || ++presses > 2) void stop(130);
      else job.signal(presses === 1 ? "SIGINT" : "SIGTERM");
    });
    let asked = false;
    process.on("SIGTERM", () => {
      if (returning || asked) void stop(143);
      asked = true;
      job.signal("SIGTERM");
    });
    const { code, ms } = await job.done.finally(back.drop);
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
    return code;
  } finally {
    c.close();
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

/** GitHub's short-lived link to a commit's files. With it the machine needs no login, and the laptop sends nothing. */
async function archiveLink(origin: string | null, commit: string): Promise<string | undefined> {
  if (!origin?.startsWith("github.com/")) return undefined;
  const token = await run(["gh", "auth", "token"], { allowFail: true }).catch(() => null);
  if (token?.code !== 0) return undefined;
  const r = await fetch(`https://api.github.com/repos/${origin.slice("github.com/".length)}/tarball/${commit}`, {
    redirect: "manual",
    headers: { Authorization: `Bearer ${Buffer.from(token.stdout).toString().trim()}` },
  }).catch(() => null);
  return r?.headers.get("location") ?? undefined;
}

async function buildBase(args: string[]): Promise<number> {
  if (args.length > 0 && args[0] !== "--host") raise(`${args[0]} isn't an option of heatpipe base build`);
  const p = await resolveProject(process.cwd(), configDir());
  if (!p.project.base) raise(`${p.project.name} has no [base] in its config, so there is nothing to build.`);
  const common = await run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const gitDir = Buffer.from(common.stdout).toString().trim();
  const ref = `refs/remotes/origin/${p.project.branch}`;
  const commit = await git({ gitDir }, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]).catch(() =>
    raise(`This repo has no ${ref}. Run git fetch first.`),
  );
  const [c, url] = await Promise.all([open(p, args[1]), archiveLink(p.origin, commit)]);
  try {
    const start = performance.now();
    say(`heatpipe: building a base of ${p.project.branch} at ${commit.slice(0, 9)}`);
    const info = await requestBase(c, { gitDir, commit, spec: p.project.base!, url }, (line) => say(`  ${line}`));
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    say(`heatpipe: base ${info.id} is ready, ${Math.ceil(info.bytes / 1e6)} MB, in ${seconds} s`);
    return 0;
  } finally {
    c.close();
  }
}

async function main(args: string[]): Promise<number> {
  const [first, second, ...rest] = args;
  if (first === "run") return runCommand(args.slice(1));
  if (first === "base" && second === "build") return buildBase(rest);
  if (first === "--help" || first === "-h" || first === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  throw new UsageError(HELP);
}

// `heatpipe run … | head`: the reader has what it wanted, so there is nothing to say.
process.stdout.on("error", () => process.exit(0));
main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    say(e instanceof UsageError ? e.message : `heatpipe: ${e.message}`);
    process.exit(FAILED);
  },
);
