#!/bin/sh
# Makes a fresh Ubuntu 24.04 ready for heatpipe, as root. Safe to run again.
set -eu
BUN=1.5.0
export DEBIAN_FRONTEND=noninteractive

apt-get -o DPkg::Lock::Timeout=120 update -q
apt-get -o DPkg::Lock::Timeout=120 install -yq --no-install-recommends \
  ca-certificates curl git openssh-server squashfs-tools unzip util-linux xz-utils

# The user commands run as. A fixed number, because a packed base carries its owners from one machine to the next; not 1000,
# which some images already give to someone.
id hp >/dev/null 2>&1 || useradd --create-home --uid 7700 --shell /bin/bash hp

if [ "$(bun --version 2>/dev/null || true)" != "$BUN" ]; then
  work=$(mktemp -d)
  curl -fsSL -o "$work/bun.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$BUN/bun-linux-x64.zip"
  unzip -q "$work/bun.zip" -d "$work"
  install -m 755 "$work/bun-linux-x64/bun" /usr/local/bin/bun
  rm -rf "$work"
fi

mkdir -p /var/lib/heatpipe /w
