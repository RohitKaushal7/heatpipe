# The website

The homepage and the docs, as a static [Astro](https://astro.build) site: [heatpipe.reuk.dev](https://heatpipe.reuk.dev).

```sh
cd site && bun install
bun run dev      # http://localhost:4321
bun run build    # into dist/
bun run check    # types, also of the .astro files
```

It has a `package.json` of its own, so that working on heatpipe doesn't install Astro. The rest is heatpipe's: `bun run check` in the repo looks over
its style, and `bun test ./test/site.test.ts` over what it says.

## Deploying

By hand, from a commit without open changes. Nothing on GitHub does it. The site has versions of its own, tags named `site-v…`, so that they aren't
taken for heatpipe's; a page says its version in `<meta name="version">`.

```sh
git tag -a site-vX.Y.Z -m "site-vX.Y.Z" -m "- what is new, in plain words"
cd site && bun run deploy     # the worker "heatpipe" on Cloudflare: only files, no code
git push origin main site-vX.Y.Z
```

The docs are part of the site: a change in `docs/` or the repo's README shows after the next deploy.

## It says what heatpipe does

- **"Try a command"** runs `src/laptop/heavy.ts` and `decide.ts` in the browser. `src/routing/ask.ts` gathers what they ask for from a line of text. The test
  runs the real `heatpipe why` for two dozen commands and compares every word. So those two files must do without what a browser lacks;
  `src/routing/browser.ts` and `paths.ts` stand in for the little of Bun and Node that they use.
- **The list in the example** (`src/routing/shop.ts`) is what `heatpipe init` proposes for such a project.
- **The docs** are `README.md` and `docs/*.md`, where they are. A new file in `docs/` gets a page by itself; `src/docs/links.ts` has the menu's order. What
  lies in folders of `docs/` isn't published.
- **The colours** come from `src/status/colors.ts`, and the logo from `brand/`.
- **What was measured**, the price and the setup are in `src/data/project.ts`. npm, the AUR and Homebrew go there with the release.

## What is where

| Folder         | What                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `src/camera/`  | the picture at the top: where things are (`scene`), how warm (`warmth`), what runs (`work`), and the drawing (`paint`) |
| `src/agents/`  | "5 agents, one laptop": the model, and what is drawn of it, by the build for 5 and by the browser for the rest         |
| `src/routing/` | "How does it know what's heavy?"                                                                                       |
| `src/lib/`     | `whileSeen`: whatever moves goes through it, so that nothing runs unseen                                               |

The picture is drawn with WebGL, and on a plain canvas where there is none. Without JavaScript all of the text is there, and what would do nothing isn't.
