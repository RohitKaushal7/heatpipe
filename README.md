# heatpipe

Runs heavy commands on cloud machines as if they were part of your laptop.

```sh
heatpipe run -- pnpm test
heatpipe run --with ~/scratch/film --out film.mp4 -- node render.mjs
```

The exact folder you're in, uncommitted edits included, is on the machine a fraction of a second later. The command runs
there; its output, exit code and results come back. Any command works, not only npm scripts.

Status: being built. Nothing here runs yet. Start with [PRODUCT.md](PRODUCT.md) and [CONTEXT.md](CONTEXT.md).
