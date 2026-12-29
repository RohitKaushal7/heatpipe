/** The project that the page takes as its example. `init` proposes this list for it; a test holds the two together. */
export const SHOP = {
  name: "shop",
  package: {
    packageManager: "pnpm@11.1.2",
    scripts: {
      dev: "vite",
      build: "vite build",
      test: "vitest run",
      "test:watch": "vitest --watch",
      typecheck: "tsc --noEmit",
    } as Record<string, string>,
    dependencies: { remotion: "4.0.0" },
    devDependencies: { typescript: "6.0.3", vitest: "5.1.2" },
  },
  commands: ["pnpm test", "pnpm typecheck", "tsc", "vitest"],
  renders: ["remotion render", "ffmpeg"],
  config: "~/.config/heatpipe/projects/shop.toml",
};
