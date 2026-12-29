#!/bin/sh
# Stands in for Docker in a test's machine, which is heatpipe's container and the machine around it at once. Files in /run make it fail:
#   docker-stopped    the container is stopped      no-way-in    it runs, but nobody gets into it
#   docker-starting   Docker itself isn't there yet, as on a machine that has just been switched on
id=$(printf '%064d' 7)
running=true
if [ -e /run/docker-starting ]; then
  echo "failed to connect to the docker API: dial unix /var/run/docker.sock: connect: no such file or directory" >&2; exit 1
fi
[ ! -e /run/docker-stopped ] || running=false
case "$1 $2" in
  "version -f") echo 29.0.0 ;;
  "inspect --type")
    echo "$id|box|$running|$(awk '/^MemTotal:/ { printf "%.0f", $2 * 1024 }' /proc/meminfo)|0-$(($(getconf _NPROCESSORS_ONLN) - 1))" ;;
  "exec -i")
    [ $running = true ] || { echo "Error response from daemon: container $id is not running" >&2; exit 1; }
    shift 3
    case "$*" in *"sshd -i") echo x >> /run/ways-in; [ ! -e /run/no-way-in ] || { echo "nobody gets in here" >&2; exit 1; } ;; esac
    exec "$@" ;;
  "update --memory") echo "$*" >> /run/docker-updates ;;
  *) echo "this test's docker doesn't know: $*" >&2; exit 1 ;;
esac
