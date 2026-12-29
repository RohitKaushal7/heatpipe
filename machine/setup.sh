#!/bin/sh
# Makes a fresh Ubuntu 24.04 ready for heatpipe, as root. Safe to run again. heatpipe runs it itself: on the machines it makes in a cloud,
# and in the container it makes on a machine of somebody's own, which has the file /etc/heatpipe/box.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=/usr/local/lib/heatpipe
BUN=1.5.0
BUN_SUM=a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e
MISE=2026.12.15
MISE_SUM=96391ec0da41ec9409ca52f0c17bd795e4264f2af30dc344b6f8e42a73ce2aaf
# (libatomic1: Node and pnpm as downloaded need it, and a small Ubuntu lacks it)
PACKAGES="ca-certificates curl git libatomic1 nftables openssh-server squashfs-tools unzip util-linux xz-utils"
export DEBIAN_FRONTEND=noninteractive

mkdir -p "$LIB" /var/lib/heatpipe /var/cache/heatpipe /w
for f in off.sh oracle-stop.sh setup.sh firewall.nft heatpipe-firewall.service heatpipe-off.service heatpipe-off.timer heatpipe-runner.service; do
  [ "$HERE" = "$LIB" ] || install -m 644 "$HERE/$f" "$LIB/$f"
done

# shellcheck disable=SC2086
if ! dpkg -s $PACKAGES >/dev/null 2>&1; then
  apt-get -o DPkg::Lock::Timeout=300 update -q
  apt-get -o DPkg::Lock::Timeout=300 install -yq --no-install-recommends $PACKAGES
fi

# The user commands run as. A fixed number, because a packed base carries its owners from one machine to the next; not 1000,
# which some images already give to someone.
id hp >/dev/null 2>&1 || useradd --create-home --uid 7700 --shell /bin/bash hp
# pnpm would put its store inside the project, which is on another mount than the home. The first file is for pnpm 11.
install -d -o hp -g hp /home/hp/.config /home/hp/.config/pnpm
echo 'storeDir: /home/hp/pnpm-store' > /home/hp/.config/pnpm/config.yaml
echo 'store-dir=/home/hp/pnpm-store' > /home/hp/.config/pnpm/rc

# Downloads a file once, and never uses one that isn't exactly what it should be.
download() { # name, address, sha256
  file=/var/cache/heatpipe/$1
  echo "$3  $file" | sha256sum -c --quiet 2>/dev/null || curl -fsSL --retry 3 -o "$file" "$2"
  echo "$3  $file" | sha256sum -c --quiet
}
if [ "$(/usr/local/bin/bun --version 2>/dev/null || true)" != "$BUN" ]; then
  download bun-linux-x64.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN/bun-linux-x64.zip" "$BUN_SUM"
  work=$(mktemp -d)
  unzip -q /var/cache/heatpipe/bun-linux-x64.zip -d "$work"
  install -m 755 "$work/bun-linux-x64/bun" /usr/local/bin/bun
  rm -rf "$work"
fi
if [ "$(cat "$LIB/mise-version" 2>/dev/null || true)" != "$MISE" ]; then
  name=mise-v$MISE-linux-x64.tar.xz
  download "$name" "https://github.com/jdx/mise/releases/download/v$MISE/$name" "$MISE_SUM"
  work=$(mktemp -d)
  tar -xJf "/var/cache/heatpipe/$name" -C "$work"
  install -m 755 "$work/mise/bin/mise" "$LIB/mise" # (not in PATH: it is heatpipe's, not the project's)
  echo "$MISE" > "$LIB/mise-version"
  rm -rf "$work"
fi
rm -rf /var/cache/heatpipe
[ -f "$LIB/updated-at" ] || date -u +%F > "$LIB/updated-at" # (the runner has Ubuntu updated a month from here)

for f in heatpipe-off.service heatpipe-off.timer heatpipe-runner.service; do install -m 644 "$LIB/$f" "/etc/systemd/system/$f"; done
running() { [ -d /run/systemd/system ]; }
if running; then systemctl daemon-reload; fi
systemctl enable -q heatpipe-runner.service
box=no
if [ -f /etc/heatpipe/box ]; then
  box=yes
  # Nothing runs here without the firewall and what it has to know of the machine around, which heatpipe brings after every start. And a
  # container's /dev is made anew at every start, without the devices that bases are mounted by.
  mkdir -p /etc/systemd/system/heatpipe-runner.service.d
  cat > /etc/systemd/system/heatpipe-runner.service.d/box.conf <<'EOF'
[Unit]
ConditionPathExists=/run/heatpipe-host.nft

[Service]
ExecStartPre=/bin/sh -c 'i=0; while [ $$i -lt 256 ]; do [ -b /dev/loop$$i ] || mknod -m 660 /dev/loop$$i b 7 $$i; i=$$((i + 1)); done'
EOF
fi
ours=$box
# (heatpipe says that it made this machine, so the cloud's metadata has to say so too. It may only not answer at this moment)
for i in 1 2 3 4 5; do
  [ $ours = no ] || break
  if sh "$LIB/off.sh" ours; then ours=yes; elif [ -n "${HEATPIPE_MADE:-}" ]; then sleep 1; else break; fi
done
if [ $ours = no ] && [ -n "${HEATPIPE_MADE:-}" ]; then
  echo "The cloud didn't confirm that heatpipe created this machine, so it gets no firewall and can't be used." >&2
  exit 1
fi
if [ $ours = yes ]; then
  # At every boot by a service of our own: Ubuntu's nftables.service doesn't run everywhere.
  install -m 644 "$LIB/heatpipe-firewall.service" /etc/systemd/system/heatpipe-firewall.service
  systemctl daemon-reload
  systemctl enable -q heatpipe-firewall.service
  systemctl restart heatpipe-firewall.service
  # And without it nothing runs: a command could get at the machine's own keys.
  mkdir -p /etc/systemd/system/heatpipe-runner.service.d
  cat > /etc/systemd/system/heatpipe-runner.service.d/firewall.conf <<'EOF'
[Unit]
After=heatpipe-firewall.service

[Service]
ExecStartPre=/bin/sh -c 'nft list table inet heatpipe > /dev/null'
EOF
  systemctl daemon-reload
  systemctl disable -q --now apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
  [ $box = yes ] || systemctl enable -q --now heatpipe-off.timer
fi
