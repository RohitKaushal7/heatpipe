import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";

/** heatpipe's rules ask Node for two functions about paths. In a browser they get the site's own. */
const pathsForBrowsers = {
  name: "heatpipe-paths",
  enforce: "pre" as const,
  resolveId(id: string, from?: string) {
    return id === "node:path" && /\/src\/(laptop\/heavy|shared\/secrets)\.ts$/.test(from ?? "")
      ? fileURLToPath(new URL("./src/routing/paths.ts", import.meta.url))
      : null;
  },
};

export default defineConfig({
  site: "https://heatpipe.reuk.dev",
  output: "static",
  // (its default takes the space out between two words when a tag begins on the next line)
  compressHTML: true,
  devToolbar: { enabled: false },
  markdown: { shikiConfig: { theme: "css-variables" } },
  vite: {
    plugins: [pathsForBrowsers, tailwindcss()],
    define: { __VERSION__: JSON.stringify(process.env.APP_VERSION ?? "dev") },
    // The logo, the docs, the heat scale and the routing rules are heatpipe's own files, a folder up.
    server: { fs: { allow: [".."] } },
  },
});
