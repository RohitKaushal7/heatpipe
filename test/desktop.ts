import path from "node:path";
import { executable, tempDir } from "./fixtures.ts";

/** Stands in for somebody's clipboard, browser, pager and editor, so that no test touches those of whoever runs it. */
export async function desktop() {
  const dir = await tempDir({
    clipboard: '#!/bin/sh\ncat > "$0.has"\n',
    browser: '#!/bin/sh\necho "$1" >> "$0.has"\n',
    pager: '#!/bin/sh\ncat > "$0.has"\n',
    editor: '#!/bin/sh\necho "# edited" >> "$1"\necho "$1" > "$0.has"\n',
  });
  const at = (name: string) => path.join(dir, name);
  for (const name of ["clipboard", "browser", "pager", "editor"]) await executable(at(name));
  return {
    env: {
      ...{ HEATPIPE_CLIPBOARD: at("clipboard"), HEATPIPE_BROWSER: at("browser") },
      ...{ PAGER: at("pager"), EDITOR: at("editor"), VISUAL: "" },
    },
    /** What it was given, or null. */
    async has(name: "clipboard" | "browser" | "pager" | "editor"): Promise<string | null> {
      const file = Bun.file(`${at(name)}.has`);
      return (await file.exists()) ? file.text() : null;
    },
  };
}
