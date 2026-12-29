# Written by heatpipe. Your shell's start-up file reads it, and Claude Code before each command. It puts heatpipe's stand-ins first
# in PATH, and notes which variables there are, so that one that is set for a single command can be told from them.
case "$PATH:" in
  "@DIR@:"*) ;;
  *) PATH="@DIR@:$PATH" ;;
esac
export PATH
# Each with its length only, unless it is as short as "1" or "yes": values can be secrets.
HEATPIPE_KNOWN=" "
if [ -n "${ZSH_VERSION-}" ]; then
  eval 'for heatpipe_name in ${(k)parameters[(R)*export*]}; do
    heatpipe_value=${(P)heatpipe_name}
    if [ ${#heatpipe_value} -le 3 ]; then HEATPIPE_KNOWN="$HEATPIPE_KNOWN$heatpipe_name=${heatpipe_value//[[:space:]]/_} "
    else HEATPIPE_KNOWN="$HEATPIPE_KNOWN$heatpipe_name:${#heatpipe_value} "; fi
  done'
elif [ -n "${BASH_VERSION-}" ]; then
  for heatpipe_name in $(compgen -e); do
    heatpipe_value=${!heatpipe_name}
    if [ ${#heatpipe_value} -le 3 ]; then HEATPIPE_KNOWN="$HEATPIPE_KNOWN$heatpipe_name=${heatpipe_value//[[:space:]]/_} "
    else HEATPIPE_KNOWN="$HEATPIPE_KNOWN$heatpipe_name:${#heatpipe_value} "; fi
  done
fi
export HEATPIPE_KNOWN
unset heatpipe_name heatpipe_value
# mise is a function in a shell where it is active, and starts its program by its whole path.
if typeset -f mise >/dev/null 2>&1 && ! typeset -f heatpipe_mise >/dev/null 2>&1; then
  eval "heatpipe_$(typeset -f mise)"
  mise() {
    case "${1-}" in
      exec | x) command mise "$@" ;;
      *) heatpipe_mise "$@" ;;
    esac
  }
fi
