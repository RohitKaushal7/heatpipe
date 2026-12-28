import path from "node:path";
import { executable, tempDir } from "./fixtures.ts";

/** A stand-in for wrangler that keeps what it was given and what it saw. */
export async function wrangler(url = "https://heatpipe-watcher-12345678-work.rohit.workers.dev") {
  const kept = await tempDir();
  const bin = await tempDir({
    wrangler: `#!/bin/sh
echo "$*" >> ${kept}/args
case "$1" in
  whoami) echo '{"loggedIn":true,"accounts":[{"id":"abc","name":"Mine"}]}';;
  deploy) env > ${kept}/env; cp wrangler.json worker.ts ${kept}/; for f in *; do [ "$f" = secrets.json ] && { stat -c %a "$f" > ${kept}/mode; cp "$f" ${kept}/given; }; done; pwd > ${kept}/pwd; echo "Deployed"; echo "  ${url}";;
esac
`,
  });
  await executable(path.join(bin, "wrangler"));
  return { kept, program: [path.join(bin, "wrangler")], read: (f: string) => Bun.file(path.join(kept, f)).text() };
}
