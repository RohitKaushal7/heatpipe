#!/bin/sh
# heatpipe's stand-in for @NAME@: sends heavy commands to a machine, and starts all others at once.
# HEATPIPE=off in front of a command runs it here.
# From here on PATH is without this folder, however it is written there: whatever is started finds the real programs.
heatpipe_path=
set -f
IFS=:
for heatpipe_dir in $PATH:; do
  [ "${heatpipe_dir:-.}" -ef "@DIR@" ] || heatpipe_path=$heatpipe_path:$heatpipe_dir
done
unset IFS
set +f
PATH=${heatpipe_path#:}
if [ "${HEATPIPE-}" != off ] && [ ! -e "@SHARE@/off" ] && [ -x "@PROGRAM@" ]; then
  case " @NAME@ $* " in
    @WORDS@)
      # What the shell has opened for the command, as for <(…): heatpipe can't tell it from what it opens itself. A redirection
      # here would be one more.
      HEATPIPE_OPEN=
      for heatpipe_fd in /proc/$$/fd/*; do
        if [ -e "$heatpipe_fd" ] && [ "${heatpipe_fd##*/}" -gt 2 ] && ! [ "$heatpipe_fd" -ef "$0" ]; then
          HEATPIPE_OPEN="$HEATPIPE_OPEN ${heatpipe_fd##*/}"
        fi
      done
      export HEATPIPE_OPEN
      exec @HEATPIPE@ caught @NAME@ "$@"
      ;;
  esac
fi
exec @NAME@ "$@"
