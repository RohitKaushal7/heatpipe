#!/bin/sh
# Stands in for Docker in a test's machine, which is heatpipe's container and the machine around it at once.
id=$(printf '%064d' 7)
case "$1 $2" in
  "version -f") echo 29.0.0 ;;
  "inspect --type")
    echo "$id|${HP_LABEL-box}|true|$(awk '/^MemTotal:/ { printf "%.0f", $2 * 1024 }' /proc/meminfo)|0-$(($(getconf _NPROCESSORS_ONLN) - 1))" ;;
  "exec -i") shift 3; exec "$@" ;;
  "update --memory") echo "$*" >> /run/docker-updates ;;
  *) echo "this test's docker doesn't know: $*" >&2; exit 1 ;;
esac
