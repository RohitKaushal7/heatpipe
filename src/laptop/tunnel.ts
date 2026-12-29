import { mkdirSync, rmSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { run } from "../shared/proc.ts";
import { RUNNER_SOCKET } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";
import { socketDir } from "./places.ts";
import { ownRunner } from "./version.ts";

/** A machine, whose host key is known beforehand. */
export type SshTarget = {
  name: string;
  address: string;
  hostKey: string;
  keyFile: string;
  /** The command that leads there, if it isn't the network: for a container on a machine of somebody's own. */
  via?: string;
  /** What a person calls it. */
  called?: string;
};
export type Tunnel = {
  /** Where the machine's runner can be reached on this laptop. */
  socket: string;
  /** Ends when the connection does, with what ssh said. */
  closed: Promise<string>;
  close(): void;
};

/** A socket's path may take 108 bytes, the last one a zero. */
const LONGEST = 107;
const NOT_SET_UP = 98;
/** For a connection to be there, finding the address included. */
const SLOWEST = 12_000;
const nameOf = (to: SshTarget) => to.called ?? to.name;

async function sshArgs(to: SshTarget, patience = 8): Promise<string[]> {
  const options = [
    "BatchMode=yes",
    `ConnectTimeout=${patience}`,
    "ForwardAgent=no",
    "ForwardX11=no",
    "ServerAliveInterval=5",
    "ServerAliveCountMax=3",
  ];
  const known = path.join(socketDir(), `known-${to.name}`);
  await writeFile(known, `${to.address} ${to.hostKey}\n`, { mode: 0o600 });
  const strict = [
    "StrictHostKeyChecking=yes",
    `UserKnownHostsFile=${known}`,
    "GlobalKnownHostsFile=/dev/null",
    "IdentitiesOnly=yes",
    "IdentityAgent=none",
    "ControlPath=none",
    "LogLevel=ERROR",
    ...(to.via ? [`ProxyCommand=${to.via}`] : []),
  ];
  // -F none: nothing in the user's own SSH configuration is about this machine.
  const all = [...options, ...strict].flatMap((o) => ["-o", o]);
  return ["ssh", "-T", "-F", "none", "-i", to.keyFile, ...all, `root@${to.address}`];
}

/** One command on the machine as root, over a connection of its own. `patience`: for how many seconds it tries to connect. */
export async function onMachine(
  to: SshTarget,
  command: string,
  input?: Uint8Array | string,
  patience?: number,
  signal?: AbortSignal,
) {
  return run([...(await sshArgs(to, patience)), command], { input, allowFail: true, signal });
}

export function unreachable(to: SshTarget, stderr: string, code: number): Error {
  const said = stderr.trim().split("\n");
  // Of two connections, one through the other, the outer one's reason is the one that says something.
  const why = to.via ? said.filter((l) => !/^(Connection closed by|kex_exchange_identification)/.test(l)) : said;
  return new Error(`Couldn't reach ${nameOf(to)}: ${why.at(-1) || `ssh exited ${code}`}`);
}

/** Puts this version's runner on the machine and starts it, unless it is there already. A runner of another version is replaced,
 * and what it was running ends with it; with `onlyIfNone` it is left there, and only started if it isn't running. */
export async function installRunner(to: SshTarget, o: { onlyIfNone?: boolean } = {}): Promise<"same" | "installed"> {
  const { bytes: runner, version } = await ownRunner();
  const name = `runner-${version}.js`;
  const look =
    `[ -x /usr/local/bin/bun ] && [ -f /etc/systemd/system/heatpipe-runner.service ] || exit ${NOT_SET_UP}; ` +
    (o.onlyIfNone
      ? "[ -s /var/lib/heatpipe/runner.js ] && systemctl start heatpipe-runner && echo same && exit; "
      : "") +
    `[ "$(readlink /var/lib/heatpipe/runner.js)" = ${name} ] && [ -s /var/lib/heatpipe/${name} ] && ` +
    "systemctl is-active -q heatpipe-runner && echo same || echo other";
  // (a cloud's machine that doesn't answer is dealt with by its keeper)
  const signal = to.via ? AbortSignal.timeout(times().change) : undefined;
  const inTime = <T>(r: T): T => {
    if (!signal?.aborted) return r;
    throw new Error(
      `${nameOf(to)} accepted heatpipe's connection, but then didn't answer for ${times().change / 1000} s`,
    );
  };
  const seen = inTime(await onMachine(to, look, undefined, undefined, signal));
  if (seen.code === NOT_SET_UP) throw new Error(`${nameOf(to)} isn't set up for heatpipe yet.`);
  if (seen.code !== 0) throw unreachable(to, seen.stderr, seen.code);
  if (Buffer.from(seen.stdout).toString().trim() === "same") return "same";
  const part = `${name}.part.${crypto.randomUUID().slice(0, 8)}`; // (moved into place whole)
  // Another laptop, or another process of this one, may be at the same thing: under a lock, and looked at once more.
  const there = `[ -s runner.js ]${o.onlyIfNone ? "" : ` && [ "$(readlink runner.js)" = ${name} ]`}`;
  const swap =
    `if ${there} && systemctl start heatpipe-runner; then rm -f ${part}; else ` +
    `sync ${part}; mv ${part} ${name}; ln -sfn ${name} runner.js; ` +
    `find . -maxdepth 1 -name 'runner-*.js' ! -name ${name} -delete; systemctl restart heatpipe-runner; fi`;
  const put =
    `set -e; cd /var/lib/heatpipe; cat > ${part}; flock .install sh -ec '${swap.replaceAll("'", `'\\''`)}'; ` +
    `for i in $(seq 100); do [ -S ${RUNNER_SOCKET} ] && exit 0; sleep 0.05; done; ` +
    "journalctl -u heatpipe-runner -n 5 -o cat >&2; exit 1";
  const r = inTime(await onMachine(to, put, runner, undefined, signal));
  if (r.code !== 0) throw new Error(`heatpipe's service on ${nameOf(to)} didn't start: ${r.stderr.trim()}`);
  return "installed";
}
/** Opens the one connection that all talk with a machine goes over. It makes the runner's socket appear at `socket`. */
export async function openTunnel(to: SshTarget, socket: string, patience?: number): Promise<Tunnel> {
  if (Buffer.byteLength(socket) > LONGEST)
    throw new Error(`${socket} is too long for a socket: at most ${LONGEST} bytes`);
  mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  rmSync(socket, { force: true }); // (so that its being there means that ssh made it)
  const args = await sshArgs(to, patience);
  const forward = ["-o", "ExitOnForwardFailure=yes", "-o", "ControlPath=none", "-L", `${socket}:${RUNNER_SOCKET}`];
  // It runs a program there that waits for the end of its input, and so ends when this process does, however it does. In a
  // session of its own: Ctrl-C in a terminal goes to every process there, and would cut the line.
  const proc = Bun.spawn([args[0]!, ...forward, ...args.slice(1), "exec cat >/dev/null"], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
    detached: true,
  });
  const said = new Response(proc.stderr).text();
  const closed = proc.exited.then(async () => (await said).trim());
  const start = performance.now();
  for (let waited = 1; ; waited = Math.min(waited * 2, 20)) {
    if (performance.now() - start > SLOWEST) {
      proc.kill();
      throw new Error(`Couldn't reach ${nameOf(to)}: no answer for ${SLOWEST / 1000} s`);
    }
    if (proc.exitCode !== null || proc.signalCode !== null) throw unreachable(to, await said, proc.exitCode ?? 255);
    if (await stat(socket).catch(() => null)) break;
    await Bun.sleep(waited);
  }
  return { socket, closed, close: () => proc.kill() };
}

/** Shell lines that write these files into a folder. */
export const filesAsScript = (dir: string, files: Record<string, string>): string =>
  Object.entries(files)
    .map(([name, text]) => `base64 -d > '${dir}/${name}' <<'EOF' || exit\n${Buffer.from(text).toString("base64")}\nEOF`)
    .join("\n");
