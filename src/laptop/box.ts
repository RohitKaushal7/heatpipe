import net from "node:net";
import { run } from "../shared/proc.ts";
import type { HandAccount } from "./config.ts";
import { settle, setupVersion } from "./settle.ts";
import type { SshTarget } from "./tunnel.ts";

// A machine of somebody's own is used through one container on it. `heatpipe init` makes it, `heatpipe remove` takes it away, and
// everything in between goes over the SSH of that machine: no port is opened there, and nothing else on it is touched.

/** What tells a container and a volume of heatpipe's from everybody else's. */
const LABEL = "dev.heatpipe=box";
/** Its name there. Only tests and trials have another. */
export const boxName = () => process.env.HEATPIPE_BOX || "heatpipe";

/** What the record knows of one. */
export type Box = {
  host: string;
  /** Docker's own id of the container: another one with its name is another one. */
  id: string;
  hostKey: string;
  /** The limits the account had when they were applied last. */
  asked: string;
  /** The setup it had last. */
  setup: string;
};
/** What there is on the machine. */
export type Host = { system: string; arch: string; name: string; cpus: number; memory: number; docker: string };
export type Found = Omit<Box, "host" | "asked"> & {
  running: boolean;
  /** In bytes. */
  memory: number;
  cpus: number;
  /** How many know a way in. */
  laptops: number;
};

/** The machine itself can't be reached, so nothing is known about it. */
export class AwayError extends Error {}
/** It answers, but heatpipe can't work there as it is. */
export class BoxError extends Error {}

const GB = 1024 ** 3;
const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
const sshTo = (a: HandAccount, patience = 8): string[] => [
  ...["ssh", "-T", ...(a.sshConfig ? ["-F", a.sshConfig] : [])],
  ...[
    "BatchMode=yes",
    `ConnectTimeout=${patience}`,
    "ForwardAgent=no",
    "ForwardX11=no",
    "ServerAliveInterval=5",
  ].flatMap((o) => ["-o", o]),
  a.host,
];

/** Whether the machine is there at all: it takes a connection where its SSH listens. That is one trip there and back, and getting into the
 * container is a dozen. Never resolves to false before the time is up; null if SSH goes there through something else, so it can't be told. */
export async function isThere(a: HandAccount, within: number): Promise<boolean | null> {
  const config = a.sshConfig ? ["-F", a.sshConfig] : [];
  const said = await run(["ssh", ...config, "-G", a.host], { allowFail: true }).catch(() => null);
  if (said?.code !== 0) return null;
  const is = lines(Buffer.from(said.stdout).toString());
  const through = [is.get("proxyjump"), is.get("proxycommand")].some((v) => v && v !== "none");
  const [host, port] = [is.get("hostname"), Number(is.get("port") ?? 22)];
  if (through || !host) return null;
  return new Promise((done) => {
    const s = net.connect({ host, port });
    const end = (yes: boolean) => {
      clearTimeout(clock);
      s.destroy();
      done(yes);
    };
    const clock = setTimeout(end, within, false);
    s.once("connect", () => end(true));
    s.on("error", () => {});
  });
}

/** Runs a script on the machine as whoever its SSH logs in. */
async function onHost(a: HandAccount, script: string, args: string[] = [], patience?: number): Promise<string> {
  const r = await run([...sshTo(a, patience), `sh -s -- ${args.map(quote).join(" ")}`], {
    input: script,
    allowFail: true,
  });
  const said = r.stderr.trim();
  if (r.code === 255)
    throw new AwayError(`${a.host} can't be reached: ${said.split("\n").at(-1) || "ssh ended without a word"}`);
  if (r.code !== 0) throw new BoxError(`${a.host}: ${said.split("\n").slice(-15).join("\n") || `exit ${r.code}`}`);
  return Buffer.from(r.stdout).toString();
}
/** Lines of "name value". */
const lines = (text: string) =>
  new Map(
    text
      .split("\n")
      .filter(Boolean)
      .map((l): [string, string] => {
        const at = l.indexOf(" ");
        return at === -1 ? [l, ""] : [l.slice(0, at), l.slice(at + 1).trim()];
      }),
  );

const SIZE = `
echo "cpus $(getconf _NPROCESSORS_ONLN)"
echo "memory $(awk '/^MemTotal:/ { printf "%.0f", $2 * 1024 }' /proc/meminfo)"
`;
/** Looks whether heatpipe can work on this machine, and changes nothing there. */
export async function lookAtHost(a: HandAccount): Promise<Host> {
  const got = lines(
    await onHost(
      a,
      `echo "system $(uname -s)"; echo "arch $(uname -m)"
[ ! -r /etc/os-release ] || (. /etc/os-release; echo "name $PRETTY_NAME")
[ "$(uname -s)" = Linux ] || exit 0
${SIZE}
if docker=$(docker version -f '{{.Server.Version}}' 2>&1); then echo "docker $docker"
else echo "refused $(echo "$docker" | tail -1)"; fi`,
    ),
  );
  const [system, arch] = [got.get("system") ?? "", got.get("arch") ?? ""];
  if (system !== "Linux")
    throw new BoxError(`${a.host} runs ${system || "something"}, and heatpipe needs Linux there.`);
  if (arch !== "x86_64")
    throw new BoxError(`${a.host} has an ${arch} processor, and heatpipe only works on x64 ones (x86_64).`);
  const refused = got.get("refused");
  if (refused !== undefined)
    throw new BoxError(
      `heatpipe needs Docker on ${a.host}, and a login there that may use it. "docker version" says: ${refused || "nothing"}`,
    );
  return {
    ...{ system, arch, name: got.get("name") ?? system, docker: got.get("docker") ?? "" },
    ...{ cpus: Number(got.get("cpus")), memory: Number(got.get("memory")) },
  };
}

/** What the container may use: what the account says, and never more than there is. Docker can't take a limit away again, so there
 * always is one. */
export function limitsOf(a: HandAccount, host: { cpus: number; memory: number }): { memory: number; cpus: number } {
  return {
    memory: Math.min(host.memory, a.memory === undefined ? host.memory : Math.round(a.memory * GB)),
    cpus: Math.min(host.cpus, a.cpus ?? host.cpus),
  };
}
const cpuset = (cpus: number) => `0-${cpus - 1}`;

const INSPECT = `{{.Id}}|{{index .Config.Labels "dev.heatpipe"}}|{{.State.Running}}|{{.HostConfig.Memory}}|{{.HostConfig.CpusetCpus}}`;
/** Finds heatpipe's container on the machine, and has it know this laptop's key and the machine's own addresses. Null if there is
 * none. */
export async function lookAtBox(
  a: HandAccount,
  key: string,
  patience?: number,
): Promise<{ box: Found | null; host: { cpus: number; memory: number } }> {
  const text = await onHost(
    a,
    `${SIZE}
said=$(docker inspect --type container -f '${INSPECT}' "$1" 2>&1) || {
  case $said in *"o such"*) exit 0 ;; esac
  echo "$said" >&2; exit 1
}
echo "box $said"
case $said in *"|box|true|"*) ;; *) exit 0 ;; esac
own=$(ip -o addr show scope global 2>/dev/null | awk '{ sub("/.*", "", $4); print $4 }'); [ -n "$own" ] || own=$(hostname -I 2>/dev/null)
docker exec -i "$1" sh -s -- "$2" "$own" <<'INSIDE'
umask 077
mkdir -p /root/.ssh
grep -qxF "$1" /root/.ssh/authorized_keys 2>/dev/null || echo "$1" >> /root/.ssh/authorized_keys
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
echo "hostKey $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
echo "setup $(cat /usr/local/lib/heatpipe/setup-version 2>/dev/null)"
echo "laptops $(grep -c . /root/.ssh/authorized_keys)"
[ -f /etc/heatpipe/box ] || exit 0
new=$(for ip in $2; do case $ip in *:*) set=host6 ;; *) set=host4 ;; esac; echo "add element inet heatpipe $set { $ip }"; done)
if [ "$new" != "$(cat /etc/heatpipe/host.nft 2>/dev/null)" ]; then
  echo "$new" > /etc/heatpipe/host.nft
  [ ! -f /usr/local/lib/heatpipe/firewall.nft ] || nft -f /usr/local/lib/heatpipe/firewall.nft
fi
INSIDE`,
    [boxName(), key],
    patience,
  );
  const got = lines(text);
  const host = { cpus: Number(got.get("cpus")), memory: Number(got.get("memory")) };
  const said = got.get("box")?.split("|");
  if (!said) return { box: null, host };
  const [id, label, running, memory, cpus] = said as [string, string, string, string, string];
  if (label !== "box")
    throw new BoxError(
      `There is a container named ${boxName()} on ${a.host} that heatpipe didn't make, so heatpipe leaves it alone. Rename or remove it first.`,
    );
  const to = /^0-(\d+)$/.exec(cpus)?.[1];
  return {
    host,
    box: {
      ...{ id, running: running === "true", hostKey: got.get("hostKey") ?? "", setup: got.get("setup") ?? "" },
      ...{
        memory: Number(memory),
        cpus: to === undefined ? 0 : Number(to) + 1,
        laptops: Number(got.get("laptops") ?? 0),
      },
    },
  };
}

const UBUNTU = "ubuntu:24.04";
/** Makes Ubuntu one with systemd, as a cloud has it. What heatpipe needs on top comes from machine/setup.sh, here as there. */
const PREPARE = `set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq --no-install-recommends systemd systemd-sysv dbus iproute2 openssh-server ca-certificates curl git \\
  libatomic1 locales nftables squashfs-tools tzdata unzip util-linux xz-utils
rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_*
systemctl mask ssh.service ssh.socket systemd-resolved systemd-networkd getty.target console-getty.service
`;
const IMAGE = `heatpipe-box:${new Bun.CryptoHasher("sha256")
  .update(UBUNTU + PREPARE)
  .digest("hex")
  .slice(0, 12)}`;
/** Makes an image, unless it is there. Not by `docker build`: its cache would stay behind for good, and nobody can tell whose it is. */
export async function makeImage(a: HandAccount, o: { image: string; from: string; prepare: string }): Promise<void> {
  await onHost(a, MAKE_IMAGE, [o.image, o.from, o.prepare]);
}
const MAKE_IMAGE = `
image=$1 from=$2 prepare=$3
docker image inspect "$image" >/dev/null 2>&1 && exit 0
had=$(docker image inspect -f yes "$from" 2>/dev/null)
leave() { # (the container by the id it was just given: that one is ours. What it was made from can only go after it)
  [ -z "$id" ] || docker rm -f "$id" >/dev/null
  [ "$had" = yes ] || docker image rm "$from" >/dev/null 2>&1
}
id=
trap leave EXIT
id=$(docker create --label ${LABEL} "$from" sh -c "$prepare") || exit
docker start -a "$id" 2>&1 | tail -15 >&2
[ "$(docker inspect -f '{{.State.ExitCode}}' "$id")" = 0 ] || exit 1
docker commit --change 'CMD ["/sbin/init"]' --change 'LABEL ${LABEL}' "$id" "$image" >/dev/null || exit
`;

/** What the container may do beyond others: mount the bases, have a firewall of its own, and say what goes last when memory runs
 * out. It isn't privileged, and sees no device of the machine's but the ones that files are mounted by. */
const RIGHTS = [
  ...["SYS_ADMIN", "NET_ADMIN", "SYS_RESOURCE"].flatMap((c) => ["--cap-add", c]),
  ...["--security-opt", "apparmor=unconfined", "--security-opt", "writable-cgroups=true", "--cgroupns", "private"],
  ...["--device", "/dev/loop-control", "--device-cgroup-rule", "b 7:* rmw"],
];

/** Makes the container. Only `heatpipe init` does, because a person asked for it. */
export async function makeBox(
  a: HandAccount,
  limits: { memory: number; cpus: number },
  say: (what: string) => void,
): Promise<void> {
  const image = process.env.HEATPIPE_BOX_IMAGE || IMAGE; // (tests bring one that is there already)
  if (image === IMAGE) {
    say("image");
    await makeImage(a, { image, from: UBUNTU, prepare: PREPARE });
  }
  say("container");
  await onHost(
    a,
    `set -e
name=$1 image=$2 memory=$3 cpus=$4 data="$1-data"; shift 4
if docker volume inspect "$data" >/dev/null 2>&1; then
  [ "$(docker volume inspect -f '{{index .Labels "dev.heatpipe"}}' "$data")" = box ] ||
    { echo "there is a volume named $data that heatpipe didn't make" >&2; exit 1; }
else docker volume create --label ${LABEL} "$data" >/dev/null; fi
id=$(docker create --name "$name" --hostname heatpipe --label ${LABEL} --stop-signal SIGRTMIN+3 --restart unless-stopped "$@" \\
  --memory "$memory" --memory-swap "$memory" --cpuset-cpus "$cpus" --pids-limit -1 \\
  --tmpfs /run --tmpfs /run/lock -v "$data:/var/lib/heatpipe" "$image")
docker start "$id" >/dev/null || { docker rm "$id" >/dev/null; exit 1; } # (by the id it was just given: that one is ours)
docker exec "$id" sh -c 'mkdir -p /etc/heatpipe && touch /etc/heatpipe/box'`,
    [boxName(), image, `${limits.memory}`, cpuset(limits.cpus), ...RIGHTS],
  );
}

/** How this laptop gets into it. */
export function targetOf(a: HandAccount, box: Pick<Box, "id" | "hostKey">, keyFile: string): SshTarget {
  const inside = `docker exec -i ${box.id} sh -c ${quote("mkdir -p /run/sshd && exec /usr/sbin/sshd -i")}`;
  const via = [...sshTo(a), inside].map(quote).join(" ").replaceAll("%", "%%");
  const name = `box-${Bun.hash(`${a.name} ${a.host}`).toString(36)}`;
  return { name, called: a.host, address: name, hostKey: box.hostKey, keyFile, via };
}

/** Finds the container, brings its limits and heatpipe's own part of it up to date, and says what to record. */
export async function useBox(
  a: HandAccount,
  key: { file: string; public: string },
  /** `hasAnswered`: what comes now may take a while. */
  o: { giveUp: AbortSignal; hasAnswered?(): void; patience?: number },
): Promise<Box> {
  const { box, host } = await lookAtBox(a, key.public, o.patience);
  o.hasAnswered?.();
  if (!box) throw new BoxError(`heatpipe isn't on ${a.host}. A person can put it there: heatpipe init, in a terminal.`);
  if (!box.running)
    throw new BoxError(`heatpipe's container on ${a.host} is stopped. To start it there: docker start ${boxName()}`);
  const limits = limitsOf(a, host);
  if (box.memory !== limits.memory || box.cpus !== limits.cpus)
    await onHost(a, 'docker update --memory "$2" --memory-swap "$2" --cpuset-cpus "$3" "$1" >/dev/null', [
      box.id,
      `${limits.memory}`,
      cpuset(limits.cpus),
    ]);
  if (box.setup !== setupVersion) await settle(targetOf(a, box, key.file), o.giveUp);
  return { host: a.host, id: box.id, hostKey: box.hostKey, asked: askedOf(a), setup: setupVersion };
}
const askedOf = (a: HandAccount) => JSON.stringify([a.memory ?? null, a.cpus ?? null]);
/** Whether the record still says how it is to be. */
export const isCurrent = (a: HandAccount, box: Box): boolean =>
  box.host === a.host && box.setup === setupVersion && box.asked === askedOf(a);

/** Removes the container this laptop has in its record, and its data. Everything is looked at again right before, by Docker's id and by
 * the label: what isn't heatpipe's is never touched. */
export async function removeBox(a: HandAccount, id: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`"${id}" can't be a container`);
  await onHost(
    a,
    `set -e
said=$(docker inspect --type container -f '{{.Id}} {{index .Config.Labels "dev.heatpipe"}}' "$1" 2>&1) || {
  case $said in *"o such"*) echo "it isn't there any more" >&2; exit 3 ;; esac
  echo "$said" >&2; exit 1
}
[ "$said" = "$1 box" ] || { echo "that container isn't heatpipe's" >&2; exit 1; }
data=$(docker inspect --type container -f '{{range .Mounts}}{{if eq .Destination "/var/lib/heatpipe"}}{{.Name}}{{end}}{{end}}' "$1")
image=$(docker inspect --type container -f '{{.Image}}' "$1")
docker rm -f "$1" >/dev/null
if [ -n "$data" ] && [ "$(docker volume inspect -f '{{index .Labels "dev.heatpipe"}}' "$data")" = box ]; then docker volume rm "$data" >/dev/null; fi
if [ "$(docker image inspect -f '{{index .Config.Labels "dev.heatpipe"}}' "$image" 2>/dev/null)" = box ]; then docker image rm "$image" >/dev/null 2>&1 || true; fi`,
    [id],
  );
}
