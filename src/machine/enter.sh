# A run's own view of the machine, before its command starts. Root, in new mount and process namespaces, as process 1: when
# this ends, everything the command started ends too. Arguments: how many mounts there are, how many of them (the first ones) are
# kept folders, each mount's from and to, then the command. PATH is the system's own here; the command gets its own at the end.
set -e
as_hp() { setpriv --reuid hp --regid hp --init-groups --no-new-privs -- "$@"; }

# Lays the run's own folder over another. Nothing here has to outlive a power cut, so no program waits until the disk has what it wrote
# (volatile): on a new machine at Oracle that takes 33 ms, and a project whose tests have a database each took minutes instead of seconds.
layer() { # what lies below, the run's own folder, where
  rm -rf "$HP_SCRATCH/$2-work/work/incompat" # (else it could be used only once, and a command comes after its install)
  set -- "lowerdir=$1,upperdir=$HP_SCRATCH/$2,workdir=$HP_SCRATCH/$2-work" "$3"
  mount -t overlay overlay -o "$1,volatile" "$2" 2>/dev/null || mount -t overlay overlay -o "$1" "$2" # (Linux before 5.10)
}
layer "$HP_SCRATCH/empty" tmp /tmp # (first: the laptop's paths below may be under /tmp)
layer "$HP_SCRATCH/empty" var-tmp /var/tmp
mount -t tmpfs -o mode=1777 tmpfs /dev/shm
layer /home/hp home /home/hp
mkdir -p "/w/$HP_NAME"
mount --bind "$HP_ROOT" "/w/$HP_NAME"

mounts=$1
kept=$2
shift 2
while [ "$mounts" -gt 0 ]; do
  # Through a link in the project, a kept folder would lie over the system's own programs, and what is in it would run as root.
  if [ "$kept" -gt 0 ]; then
    [ "$(readlink -m -- "$2")" = "$2" ] || { echo "heatpipe: the kept folder $2 leads elsewhere through a link" >&2; exit 1; }
    kept=$((kept - 1))
  fi
  [ -d "$2" ] || as_hp mkdir -p "$2" 2>/dev/null || mkdir -p "$2"
  mount --rbind "$1" "$2"
  shift 2
  mounts=$((mounts - 1))
done

# git doesn't carry empty folders, and the command may start in one.
[ -d "/w/$HP_NAME/$HP_CWD" ] || as_hp mkdir -p "/w/$HP_NAME/$HP_CWD"
cd "/w/$HP_NAME/$HP_CWD"
[ -z "$HP_AT" ] || cd "$HP_AT" # (the same place, by the laptop's name for it)
: > "$HP_SCRATCH/entered" # (from here on, an exit code is the command's)
tty=$HP_TTY
path=$HP_PATH
unset HP_SCRATCH HP_NAME HP_ROOT HP_CWD HP_AT HP_TTY HP_PATH
set +e
if [ -n "$tty" ]; then
  # A session of its own in here that the terminal belongs to, or a shell couldn't stop and resume what runs in it.
  chown hp "$(tty)"
  setsid --ctty --wait setpriv --reuid hp --regid hp --init-groups --no-new-privs -- env --default-signal=INT,TERM PATH="$path" "$@"
else
  as_hp env --default-signal=INT,TERM PATH="$path" "$@"
fi
exit $?
