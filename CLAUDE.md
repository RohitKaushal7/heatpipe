# heatpipe

Read [PRODUCT.md](PRODUCT.md), [CONTEXT.md](CONTEXT.md) and [docs/decisions/DECISIONS.md](docs/decisions/DECISIONS.md) first. Working specs and plans
are in `docs/superpowers/`, which is gitignored. Read
[DESIGN.md](DESIGN.md) before changing what a person looks at, as `heatpipe status` or the website, which is in [site/](site/README.md).

- Bun and TypeScript. `bun run test` runs what needs no machine; `bun run test:machine` needs Docker.
- The two things that must never break: running code that isn't what's on the laptop, and deleting a machine heatpipe didn't
  make. Changes near either need a test first.
- Keep names of companies, private projects and servers out of committed files: this repo may become public.
