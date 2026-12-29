# Written by heatpipe. Your shell's start-up file reads it, and Claude Code before each command. It puts heatpipe's stand-ins first
# in PATH, and notes which variables there are, so that one that is set for a single command can be told from them.
case "$PATH:" in
  "@DIR@:"*) ;;
  *) PATH="@DIR@:$PATH" ;;
esac
export PATH

# Whether the variables were noted already, by this shell or by one that is still there and in which all of this was started. What
# was set since then has to stay different. A new terminal begins anew.
heatpipe_is_noted() {
  [ -n "${HEATPIPE_KNOWN-}" ] && [ -n "${HEATPIPE_KNOWN_BY-}" ] || return 1
  [ "${heatpipe_read-}" != $$ ] || return 0
  [ -r /proc/$$/stat ] || return 1
  local heatpipe_at=$$ heatpipe_stat heatpipe_rest
  while [ "$heatpipe_at" -gt 1 ] && IFS= read -r heatpipe_stat 2>/dev/null </proc/$heatpipe_at/stat; do
    heatpipe_rest=${heatpipe_stat##*) }  # the state, the parent, the group, the session
    heatpipe_rest=${heatpipe_rest#* }
    if [ "$heatpipe_at" = $$ ]; then
      case $-,${heatpipe_rest#* * } in *i*,"$$ "*) return 1 ;; esac
    fi
    [ "${heatpipe_stat%) *})" != "$HEATPIPE_KNOWN_BY" ] || return 0
    heatpipe_at=${heatpipe_rest%% *}
  done
  return 1
}
# Each with its length only, unless it is as short as "1" or "yes": values can be secrets. (What is local here has names that nobody
# else exports, and none of them is noted.)
heatpipe_note() {
  if [ -n "${ZSH_VERSION-}" ]; then emulate -L zsh; fi
  local IFS=' 	
' heatpipe_name heatpipe_value heatpipe_all=" " heatpipe_stat
  if heatpipe_is_noted; then return 0; fi
  if [ -n "${ZSH_VERSION-}" ]; then
    eval 'for heatpipe_name in ${(k)parameters[(R)(scalar|integer|float)*export*]}; do
      heatpipe_value=${(P)heatpipe_name}
      heatpipe_add
    done'
  elif [ "${BASH_VERSINFO-0}" -ge 5 ]; then
    for heatpipe_name in $(compgen -e); do
      # (one without a value, or with several, isn't handed on)
      if [ -z "${!heatpipe_name+x}" ]; then continue; fi
      case ${!heatpipe_name@a} in *[aA]*) continue ;; esac
      heatpipe_value=${!heatpipe_name}
      heatpipe_add
    done
  else
    unset HEATPIPE_KNOWN
    return 0
  fi
  HEATPIPE_KNOWN=$heatpipe_all
  HEATPIPE_KNOWN_BY=$$
  if IFS= read -r heatpipe_stat 2>/dev/null </proc/$$/stat; then HEATPIPE_KNOWN_BY="${heatpipe_stat%) *})"; fi
  export HEATPIPE_KNOWN HEATPIPE_KNOWN_BY
}
heatpipe_add() {
  case $heatpipe_name in heatpipe_* | IFS) return 0 ;; esac
  if [ ${#heatpipe_value} -le 3 ]; then
    heatpipe_all="$heatpipe_all$heatpipe_name=${heatpipe_value//[[:space:]]/_} "
  else heatpipe_all="$heatpipe_all$heatpipe_name:${#heatpipe_value} "; fi
}
heatpipe_note
heatpipe_read=$$
unset -f heatpipe_note heatpipe_add heatpipe_is_noted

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
