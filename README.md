# heatpipe

Runs heavy commands on cloud machines as if they were part of your laptop.

```sh
heatpipe run -- pnpm test
heatpipe run --with ~/scratch/film --out film.mp4 -- node render.mjs
```

The exact folder you're in, uncommitted edits included, is on the machine a fraction of a second later. The command runs
there; its output, exit code and results come back. Any command works, from any folder, with or without git.

## Status

One machine, which you make yourself. Creating and deleting machines, and spreading work over several, come next.

## Setting it up

1. A fresh Ubuntu 24.04 you can reach as root over SSH. Run `machine/setup.sh` on it.
2. `bun install && bun run link` here puts `heatpipe` in `~/.local/bin`.
3. Say whose work may go to that machine: copy [examples/config.toml](examples/config.toml) to `~/.config/heatpipe/`. Anything
   not listed is refused.
4. For a project with packages, describe its base as in [examples/pnpm-monorepo.toml](examples/pnpm-monorepo.toml) and run
   `heatpipe base build` in it.

`heatpipe help` lists the options. Exit code 125 means heatpipe couldn't run the command; anything else is the command's own.

A run's `/tmp` and home start empty every time. If a tool keeps a cache there (tsx uses `/tmp/tsx-<user id>`), name it under
`kept`, or it is rebuilt on every run.

## What it never sends

New files that look like secrets (`.env`, keys), whatever git ignores, and more than 50 MB without being told to. Nothing is ever
written in your `.git`.

Files arrive byte for byte, line endings included. Submodules, Git LFS and content filters aren't supported yet and are refused.

## What comes back

With `--out`, whatever the command made or changed at that path. If you edited one of those files while the command ran, yours
stays and the run's version is put beside it as `<name>.from-heatpipe`.

## Working on it

`bun run test` needs nothing else. `bun run test:machine` runs the machine's side in a local Docker container. Start with
[PRODUCT.md](PRODUCT.md), [CONTEXT.md](CONTEXT.md) and [the decisions](docs/decisions/DECISIONS.md).
