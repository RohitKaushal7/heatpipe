#!/bin/sh
# heatpipe's stand-in for @NAME@: sends heavy commands to a machine, and starts all others at once.
# HEATPIPE=off in front of a command runs it here.
heatpipe_path=:$PATH:
while case $heatpipe_path in *":@DIR@:"*) ;; *) false ;; esac; do heatpipe_path=${heatpipe_path%%":@DIR@:"*}:${heatpipe_path#*":@DIR@:"}; done
heatpipe_path=${heatpipe_path#:}
PATH=${heatpipe_path%:}
if [ "${HEATPIPE-}" != off ] && [ ! -e "@SHARE@/off" ] && [ -x "@PROGRAM@" ]; then
  case " @NAME@ $* " in
    @WORDS@) exec @HEATPIPE@ caught @NAME@ "$@" ;;
  esac
fi
exec @NAME@ "$@"
