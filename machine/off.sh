#!/bin/sh
# Switches this machine off, and is the only thing in heatpipe that does. At Oracle it has Oracle do that, because one that switches
# itself off is billed as before.
#
#   off.sh ours    says (by exit code) whether heatpipe made this machine
#   off.sh now     switches it off, if it is ours. Exit code 1: it isn't, 2: the cloud was asked and didn't do it
#   off.sh check   the same, if no runner has reported for 15 minutes (heatpipe-off.timer asks every minute)
#
# Whether it is ours is the cloud's word, not this disk's: an image can be started by hand, and a machine someone made for
# themselves must never go off. No answer means no.
set -u
RUN=/run/heatpipe
HERE=$(cd "$(dirname "$0")" && pwd)
META=http://169.254.169.254/metadata/v1
ORACLE=http://169.254.169.254/opc/v2/instance

ours() {
  [ ! -f /etc/heatpipe/box ] || return 1 # (a container on somebody's own machine, whatever cloud that is in)
  [ -f "$RUN/ours" ] && { [ "$(cat "$RUN/ours")" = yes ]; return; }
  cloud=digitalocean
  tag='(^|[^A-Za-z0-9_:-])heatpipe-[a-z0-9]{8}([^A-Za-z0-9_:-]|$)'
  if name=$(curl -fsS -m 2 "$META/hostname" 2>/dev/null); then
    tags=$(curl -fsS -m 2 "$META/tags" 2>/dev/null) || return 1
  else
    cloud=oracle
    tag='"heatpipe" *: *"heatpipe-[a-z0-9]{8}"'
    name=$(curl -fsS -m 2 -H 'Authorization: Bearer Oracle' "$ORACLE/displayName" 2>/dev/null) || return 1
    tags=$(curl -fsS -m 2 -H 'Authorization: Bearer Oracle' "$ORACLE/freeformTags/" 2>/dev/null) || return 1
  fi
  answer=no
  if printf '%s\n' "$name" | grep -Eqx 'heatpipe-[a-z]{6}' && printf '%s\n' "$tags" | grep -Eq "$tag"; then
    answer=yes
  fi
  mkdir -p "$RUN" && echo "$cloud" > "$RUN/cloud" && echo "$answer" > "$RUN/ours"
  [ "$answer" = yes ]
}

now() {
  ours || return 1
  logger -t heatpipe "switching off: $1" 2>/dev/null
  if [ "$(cat "$RUN/cloud" 2>/dev/null)" = oracle ]; then
    # If that fails it stays on. Switched off it would cost the same, with nothing left to ask again, as the timer and the runner do.
    sync
    sh "$HERE/oracle-stop.sh" && return
    logger -t heatpipe "Oracle didn't stop this machine. It is asked again in a minute" 2>/dev/null
    return 2
  fi
  systemctl poweroff
}

check() {
  if [ -f "$RUN/alive" ]; then
    [ -n "$(find "$RUN/alive" -mmin +15)" ] || return 0
  else
    up=$(cut -d. -f1 "${1:-/proc/uptime}")
    [ "$up" -ge 900 ] || return 0
  fi
  now "no runner for 15 minutes"
  return 0
}

case ${1:-} in
  ours) ours ;;
  now) now "${2:-asked to}" ;;
  check) check "${2:-}" ;;
  *) sed -n '2,7p' "$0"; exit 2 ;;
esac
