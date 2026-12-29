import net from "node:net";
import { run } from "../shared/proc.ts";
import { times } from "../shared/times.ts";
import type { HandAccount } from "./config.ts";
import { BOOTED, settle, setupVersion } from "./settle.ts";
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
/** It answers, but heatpipe can't work there as it is. `isFinal`: nor in a while, unless somebody does something about it. Docker that isn't
 * there yet, on a machine that is starting, isn't. */
export class BoxError extends Error {
  constructor(
    message: string,
    readonly isFinal = true,
  ) {
    super(message);
  }
}
/** What a script there ends with when it is. */
const FINAL = 97;

const GB = 1024 ** 3;
const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
const sshTo = (a: HandAccount, patience = 8): string[] => [
  ...["ssh", "-T", ...(a.sshConfig ? ["-F", a.sshConfig] : [])],
  ...[
    ...["BatchMode=yes", `ConnectTimeout=${patience}`, "ForwardAgent=no", "ForwardX11=no"],
    ...["ServerAliveInterval=5", "ServerAliveCountMax=3"],
    // One of its own: a connection that somebody's other terminals share can be dead for minutes, and ports forwarded for them aren't ours.
    ...["ControlMaster=no", "ControlPath=none", "ClearAllForwardings=yes", "RemoteCommand=none"],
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

type Hurry = {
  /** For how many seconds it tries to connect. */
  patience?: number;
  /** In ms, for all of it: Docker can hang, and a command waits. */
  within?: number;
};
/** Runs a script on the machine as whoever its SSH logs in. */
async function onHost(a: HandAccount, script: string, args: string[] = [], o: Hurry = {}): Promise<string> {
  const within = o.within ?? times().look;
  const signal = AbortSignal.timeout(within);
  const r = await run([...sshTo(a, o.patience), `sh -s -- ${args.map(quote).join(" ")}`], {
    ...{ input: script, allowFail: true, signal },
  });
  const said = r.stderr.trim();
  if (signal.aborted)
    throw new AwayError(
      `${a.host} can't be used, because it or its Docker didn't answer for ${Math.round(within / 1000)} s`,
    );
  if (r.code === 255)
    throw new AwayError(
      `${a.host} can't be reached: ${said.split("\n").at(-1) || "ssh ended without an error message"}`,
    );
  if (r.code !== 0)
    throw new BoxError(`${a.host}: ${said.split("\n").slice(-15).join("\n") || `exit ${r.code}`}`, r.code === FINAL);
  return Buffer.from(r.stdout).toString();
}
/** `ask <format> <container>` says that of the container, or nothing if there is none. Only Docker's own word for that counts: one that is
 * stopped says "no such file" of its socket. And what it warns of is no answer. */
const ASK = `
PATH="$PATH:/usr/local/bin:/usr/sbin:/sbin" # (an SSH that isn't a person's login may have less)
command -v docker >/dev/null || { echo "Docker isn't installed on that machine" >&2; exit ${FINAL}; }
ask() {
  if said=$(docker inspect --type container -f "$1" "$2" 2>/dev/null); then echo "$said"; return 0; fi
  why=$(docker inspect --type container -f x "$2" 2>&1 >/dev/null) || true
  case $why in *[Nn]"o such container"* | *[Nn]"o such object"*) return 0 ;; esac
  echo "\${why:-docker inspect failed}" >&2
  case $why in *"ermission denied"*) return ${FINAL} ;; esac
  return 1
}
`;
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
if docker=$(docker version -f '{{.Server.Version}}' 2>/dev/null); then echo "docker $docker"
else echo "refused $(docker version -f x 2>&1 >/dev/null | tail -1)"; fi`,
    ),
  );
  const [system, arch] = [got.get("system") ?? "", got.get("arch") ?? ""];
  if (system !== "Linux")
    throw new BoxError(`${a.host} runs ${system || "an unknown system"}, but heatpipe needs Linux.`);
  if (arch !== "x86_64")
    throw new BoxError(`${a.host} has an ${arch} processor, but heatpipe only supports x64 (x86_64).`);
  const refused = got.get("refused");
  if (refused !== undefined)
    throw new BoxError(
      `heatpipe needs Docker on ${a.host}, and a login that is allowed to use it. "docker version" says: ${refused || "nothing"}`,
    );
  return {
    ...{ system, arch, name: got.get("name") ?? system, docker: got.get("docker") ?? "" },
    ...{ cpus: Number(got.get("cpus")), memory: Number(got.get("memory")) },
  };
}

export type Limits = { memory: number; cpus: number };
/** What the container is to have: what the account says, and never more than there is. What it doesn't say stays as it is, since another
 * laptop may have set that. Docker can't take a limit away again, so there always is one. */
export function limitsOf(a: HandAccount, host: Limits, now: Limits = host): Limits {
  return {
    memory: Math.min(host.memory, a.memory === undefined ? now.memory || host.memory : Math.round(a.memory * GB)),
    cpus: Math.min(host.cpus, a.cpus ?? (now.cpus || host.cpus)),
  };
}
const cpuset = (cpus: number) => `0-${cpus - 1}`;

const INSPECT = `{{.Id}}|{{index .Config.Labels "dev.heatpipe"}}|{{.State.Running}}|{{.HostConfig.Memory}}|{{.HostConfig.CpusetCpus}}`;
/** Where the machine's own addresses are kept, for the firewall. It is gone at every start of the container, and without it no command is let
 * in: the machine may have others by then. */
const ADDRESSES = "/run/heatpipe-host.nft";
/** Finds heatpipe's container on the machine and has it know the machine's own addresses, and this laptop's key if there is one to give.
 * Null if there is none. */
export async function lookAtBox(
  a: HandAccount,
  key: string | null,
  o: Hurry = {},
): Promise<{ box: Found | null; host: Limits }> {
  const text = await onHost(
    a,
    `${SIZE}${ASK}
said=$(ask '${INSPECT}' "$1") || exit $?
[ -n "$said" ] || exit 0
echo "box $said"
case $said in *"|box|true|"*) ;; *) exit 0 ;; esac
own=$(ip -o addr show scope global 2>/dev/null | awk '{ print $4 }'); [ -n "$own" ] || own=$(hostname -I 2>/dev/null)
[ -n "$own" ] || { echo "heatpipe can't read that machine's network addresses, so it couldn't block access to the machine's own services" >&2; exit ${FINAL}; }
docker exec -i "$1" sh -s -- "$2" "$own" <<'INSIDE'
umask 077
lib=/usr/local/lib/heatpipe
mkdir -p /root/.ssh
[ -z "$1" ] || grep -qxF "$1" /root/.ssh/authorized_keys 2>/dev/null || echo "$1" >> /root/.ssh/authorized_keys
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
# The label says that this is one, so what goes by that has to know it too. Without it, it was set up without a firewall.
[ -f /etc/heatpipe/box ] || { mkdir -p /etc/heatpipe && touch /etc/heatpipe/box && rm -f $lib/setup-version; }
# Its addresses; of IPv6 with everything in the same network, which at home is every other device.
new=$(for ip in $2; do case $ip in
  *:*) size=\${ip##*/}; case $size in "" | *[!0-9]*) size=64 ;; esac; [ $size -le 64 ] || size=64
    echo "add element inet heatpipe host6 { \${ip%/*}/$size }" ;;
  *) echo "add element inet heatpipe host4 { \${ip%/*} }" ;;
esac; done)
# Names are asked for where this container is told to, and at no other name server around.
to() { awk -v six="$1" '$1 == "nameserver" && (index($2, ":") > 0) == six { printf "%s%s", (n++ ? ", " : ""), $2 }' /etc/resolv.conf; }
dns4=$(to 0) dns6=$(to 1) but4= but6= asks="insert rule inet heatpipe output meta skuid 7700 meta l4proto { tcp, udp } th dport 53"
[ -z "$dns4" ] || but4="ip daddr != { $dns4 }"
[ -z "$dns6" ] || but6="ip6 daddr != { $dns6 }"
new="$new
$asks $but4 ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } reject
$asks $but4 ip daddr @host4 reject
$asks $but6 ip6 daddr { fc00::/7, fe80::/10 } reject
$asks $but6 ip6 daddr @host6 reject"
if [ ! -f ${ADDRESSES} ] || [ "$new" != "$(cat ${ADDRESSES})" ]; then
  echo "$new" > ${ADDRESSES}
  if [ -f $lib/setup-version ]; then
  ${BOOTED}
    if ! systemctl restart heatpipe-firewall 2>/dev/null; then
      rm -f ${ADDRESSES} # (which keeps the runner from starting, and has the next look try again)
      echo "the firewall in heatpipe's container didn't load, so heatpipe doesn't run anything there" >&2
      exit 1
    fi
    [ ! -e /var/lib/heatpipe/runner.js ] || systemctl start heatpipe-runner
  fi
fi
echo "hostKey $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
echo "setup $(cat $lib/setup-version 2>/dev/null)"
echo "laptops $(grep -c . /root/.ssh/authorized_keys)"
INSIDE`,
    [boxName(), key ?? ""],
    o,
  );
  const got = lines(text);
  const host = { cpus: Number(got.get("cpus")), memory: Number(got.get("memory")) };
  const said = got.get("box")?.split("|");
  if (!said) return { box: null, host };
  const [id, label, running, memory, cpus] = said as [string, string, string, string, string];
  if (label !== "box")
    throw new BoxError(
      `There is a container named ${boxName()} on ${a.host} that heatpipe didn't create, so heatpipe won't touch it. Rename or remove it first.`,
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
  await onHost(a, MAKE_IMAGE, [o.image, o.from, o.prepare], { within: times().building });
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
export const RIGHTS = [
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
name=$1 image=$2 memory=$3 cpus=$4 data="$1-data" id= made=; shift 4
undo() { # (only what was made just now, by the id or in the moment it was made)
  [ -z "$id" ] || docker rm "$id" >/dev/null
  [ -z "$made" ] || docker volume rm "$data" >/dev/null
}
trap 'undo' EXIT
if docker volume inspect "$data" >/dev/null 2>&1; then
  [ "$(docker volume inspect -f '{{index .Labels "dev.heatpipe"}}' "$data" 2>/dev/null)" = box ] ||
    { echo "there is a volume named $data that heatpipe didn't create" >&2; exit 1; }
else docker volume create --label ${LABEL} "$data" >/dev/null; made=yes; fi
id=$(docker create --name "$name" --hostname heatpipe --label ${LABEL} --stop-signal SIGRTMIN+3 --restart unless-stopped "$@" \\
  --memory "$memory" --memory-swap "$memory" --cpuset-cpus "$cpus" --pids-limit -1 \\
  --tmpfs /run --tmpfs /run/lock -v "$data:/var/lib/heatpipe" "$image")
docker start "$id" >/dev/null
trap - EXIT`,
    [boxName(), image, `${limits.memory}`, cpuset(limits.cpus), ...RIGHTS],
    { within: times().change },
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
  o: {
    giveUp: AbortSignal;
    patience?: number;
    /** It has answered, and now heatpipe is set up in it, which takes a minute or more. */
    settling?(): void;
  },
): Promise<Box> {
  const { box, host } = await lookAtBox(a, key.public, { patience: o.patience });
  if (!box)
    throw new BoxError(
      `heatpipe isn't installed on ${a.host}. A person can install it by running heatpipe init in a terminal.`,
    );
  if (!box.running)
    throw new BoxError(
      `heatpipe's container on ${a.host} is stopped. To start it, run this on ${a.host}: docker start ${boxName()}`,
      false,
    );
  const limits = limitsOf(a, host, box);
  if (box.memory !== limits.memory || box.cpus !== limits.cpus)
    await onHost(a, 'docker update --memory "$2" --memory-swap "$2" --cpuset-cpus "$3" "$1" >/dev/null', [
      box.id,
      `${limits.memory}`,
      cpuset(limits.cpus),
    ]);
  if (box.setup !== setupVersion) {
    o.settling?.();
    await settle(targetOf(a, box, key.file), AbortSignal.any([o.giveUp, AbortSignal.timeout(times().settle)]));
  }
  return recordOf(a, box);
}
/** `setup`: what it has, if that isn't what this heatpipe brings. */
export const recordOf = (a: HandAccount, box: Found, setup = setupVersion): Box => ({
  ...{ host: a.host, id: box.id, hostKey: box.hostKey, asked: askedOf(a), setup },
});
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
${ASK}
said=$(ask '{{.Id}} {{index .Config.Labels "dev.heatpipe"}}' "$1")
[ -n "$said" ] || { echo "it no longer exists" >&2; exit 3; }
[ "$said" = "$1 box" ] || { echo "that container isn't heatpipe's" >&2; exit 1; }
data=$(ask '{{range .Mounts}}{{if eq .Destination "/var/lib/heatpipe"}}{{.Name}}{{end}}{{end}}' "$1")
image=$(ask '{{.Image}}' "$1")
docker rm -f "$1" >/dev/null
if [ -n "$data" ] && [ "$(docker volume inspect -f '{{index .Labels "dev.heatpipe"}}' "$data")" = box ]; then docker volume rm "$data" >/dev/null; fi
if [ "$(docker image inspect -f '{{index .Config.Labels "dev.heatpipe"}}' "$image" 2>/dev/null)" = box ]; then docker image rm "$image" >/dev/null 2>&1 || true; fi`,
    [id],
    { within: times().change },
  );
}
