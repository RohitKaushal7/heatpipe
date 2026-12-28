#!/usr/bin/env bash
# Runs the tests that need Docker, four files side by side, and leaves nothing behind but the two images they start from.
#   scripts/test-machine.sh [files...]
set -uo pipefail
cd "$(dirname "$0")/.."
export HEATPIPE_TEST_RUN=$$
remove() { # everything whose name starts with $1
  local found
  found=$(docker ps -a --format '{{.Names}}' | grep "^$1"); [ -z "$found" ] || docker rm -f $found >/dev/null
  found=$(docker volume ls -q | grep "^$1"); [ -z "$found" ] || docker volume rm $found >/dev/null
  found=$(docker image ls --format '{{.Repository}}' | grep "^$1"); [ -z "$found" ] || docker image rm -f $found >/dev/null
}
trap 'remove "heatpipe-test-$$-"' EXIT
# What an earlier run left that was killed.
for run in $( (docker ps -a --format '{{.Names}}'; docker volume ls -q; docker image ls --format '{{.Repository}}') |
  sed -nE 's/^heatpipe-test-([0-9]+)-.*/\1/p' | sort -u); do
  kill -0 "$run" 2>/dev/null || remove "heatpipe-test-$run-"
done
# And its daemons, whose folders are gone with it. (Only ones that were told to keep their things in a test's folder.)
for pid in $(pgrep -f 'src/cli.ts daemon'); do
  state=$(tr '\0' '\n' 2>/dev/null < "/proc/$pid/environ" | sed -n 's/^HEATPIPE_STATE=//p')
  case $state in */heatpipe-test-*) [ -d "$state" ] || kill -9 "$pid" ;; esac
done
bun run build:runner >/dev/null || exit 1
[ $# -gt 0 ] || set -- ./test/machine/*.test.ts
# (each file's concurrent tests may each have a machine: more at once than this only makes all of them late)
bun test --parallel=4 --max-concurrency=${HEATPIPE_TEST_AT_ONCE:-5} --timeout ${HEATPIPE_TEST_TIMEOUT:-60000} "$@"
