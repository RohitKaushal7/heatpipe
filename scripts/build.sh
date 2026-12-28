#!/usr/bin/env bash
# Compiles heatpipe into one program: scripts/build.sh [file], dist/heatpipe unless said otherwise.
set -euo pipefail
cd "$(dirname "$0")/.."
bun run build:runner
# A compiled program would otherwise load .env and bunfig.toml from the folder it is called in. That folder may be anybody's repo: its
# bunfig.toml could run code on this laptop, and its .env could have the cloud token sent elsewhere.
bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/cli.ts --outfile "${1:-dist/heatpipe}"
