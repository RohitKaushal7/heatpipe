#!/bin/sh
# Stands in for mise in a run. The project's own versions come first in PATH there, so `mise exec -- command` is the command.
no() {
  echo "heatpipe: on the machine only \`mise exec -- command\` works, with the versions the project states${1:+ ($1)}." >&2
  exit 1
}
while :; do case ${1-} in -*) shift ;; *) break ;; esac; done
case ${1-} in exec | x) shift ;; *) no "not \`mise ${1-}\`" ;; esac
while [ $# -gt 0 ]; do
  case $1 in
    --) shift; [ $# -gt 0 ] || no; exec "$@" ;;
    -c | --command) [ $# -gt 1 ] || no; exec sh -c "$2" ;;
    -*) shift ;;
    *) no "not with \`$1\`: set it under [tools] in the project's configuration" ;;
  esac
done
no
