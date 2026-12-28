#!/usr/bin/env bash
# Everything that has to hold before a commit: types and style, the unit tests, and the machine tests, all at the same time.
# Prints what failed, or one line for each.
cd "$(dirname "$0")/.." || exit 1
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
declare -A job
bun run check > "$logs/check" 2>&1 & job[check]=$!
bun run test > "$logs/unit" 2>&1 & job[unit]=$!
bun run test:machine > "$logs/machine" 2>&1 & job[machine]=$!
failed=0
for name in check unit machine; do
  if wait "${job[$name]}"; then
    echo "$name: $(grep -E '^(Ran|Checked)' "$logs/$name" | tail -1)"
  else
    failed=1
    echo "$name FAILED"; grep -vE '^\(pass\)|^$' "$logs/$name" | tail -80
  fi
done
exit $failed
