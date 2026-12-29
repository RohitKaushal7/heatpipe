#!/usr/bin/env bash
# Compiles heatpipe into one program: scripts/build.sh [file], dist/heatpipe unless said otherwise.
set -euo pipefail
cd "$(dirname "$0")/.."
bun run build:runner
# A compiled program would otherwise load .env and bunfig.toml from the folder it is called in. That folder may be anybody's repo: its
# bunfig.toml could run code on this laptop, and its .env could have the cloud token sent elsewhere.
# OpenTUI picks its library when it is loaded, by the system's libc. Told here, or the build looks for both and only has this one.
# --bytecode: the status page's code would otherwise be read at the start of every command, which took 17 ms more. With it all of
# them start 5 ms sooner than they did without the page.
bun build --compile --minify --bytecode --format=esm --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --define 'process.env.OPENTUI_LIBC="glibc"' src/cli.ts --outfile "${1:-dist/heatpipe}"
