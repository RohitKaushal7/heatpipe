#!/usr/bin/env bash
# One machine made by hand, until heatpipe makes its own.
#
#   scripts/droplet.sh up [tools.sh]   make it, set it up, then run tools.sh on it as root
#   scripts/droplet.sh down            delete the one `up` made, and only that one
#
# It is deleted by itself after three hours. SSH settings go to a file of their own: point an account's ssh_config at it.
set -euo pipefail
SIZE=${SIZE:-c-16} REGION=${REGION:-blr1} IMAGE=${IMAGE:-ubuntu-24-04-x64} HOURS=${HOURS:-3}
HERE=$(cd "$(dirname "$0")/.." && pwd)
STATE=${XDG_STATE_HOME:-$HOME/.local/state}/heatpipe/droplet
NAME=heatpipe-hand

down() {
  [ -f "$STATE/id" ] || { echo "there is no droplet of ours"; return; }
  doctl compute droplet delete "$(cat "$STATE/id")" --force
  systemctl --user stop heatpipe-droplet.timer 2>/dev/null || true
  rm -f "$STATE/id"
  echo "deleted"
}

up() {
  [ ! -f "$STATE/id" ] || { echo "there is one already: $(cat "$STATE/id")"; exit 1; }
  mkdir -p "$STATE"
  local key ip start=$SECONDS
  key=$(ssh-keygen -E md5 -lf ~/.ssh/id_ed25519.pub | awk '{sub("MD5:", "", $2); print $2}')
  doctl compute droplet create "$NAME" --size "$SIZE" --region "$REGION" --image "$IMAGE" --ssh-keys "$key" \
    --tag-names heatpipe --droplet-agent=false --wait --no-header --format ID,PublicIPv4 > "$STATE/made"
  cut -d' ' -f1 "$STATE/made" > "$STATE/id"
  systemd-run --user --quiet --unit heatpipe-droplet --on-active="${HOURS}h" \
    "$(command -v doctl)" compute droplet delete "$(cat "$STATE/id")" --force
  ip=$(awk '{print $2}' "$STATE/made")
  rm -f "$STATE/known_hosts"
  cat > "$STATE/ssh_config" <<EOF
Host $NAME
  HostName $ip
  User root
  StrictHostKeyChecking accept-new
  UserKnownHostsFile $STATE/known_hosts
  LogLevel ERROR
EOF
  until ssh -F "$STATE/ssh_config" -o BatchMode=yes -o ConnectTimeout=3 "$NAME" true 2>/dev/null; do sleep 1; done
  echo "reachable after $((SECONDS - start)) s: $ip"
  ssh -F "$STATE/ssh_config" "$NAME" 'cloud-init status --wait >/dev/null; sh -s' < "$HERE/machine/setup.sh" > "$STATE/setup.log" 2>&1
  [ -z "${1:-}" ] || ssh -F "$STATE/ssh_config" "$NAME" 'bash -s' < "$1" >> "$STATE/setup.log" 2>&1
  echo "ready after $((SECONDS - start)) s, deleted in $HOURS hours"
}

case ${1:-} in
  up) up "${2:-}" ;;
  down) down ;;
  *) sed -n '2,8p' "$0"; exit 2 ;;
esac
