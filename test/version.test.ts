import { expect, test } from "bun:test";
import { isKeptForAWhile } from "../src/laptop/version.ts";

test("programs that npx, bunx and the like fetch are known by where they are", () => {
  for (const at of [
    "/home/me/.npm/_npx/0a1b2c/node_modules/heatpipe/heatpipe",
    "/tmp/bunx-1000-heatpipe@latest/node_modules/heatpipe/heatpipe",
    "/home/me/.bun/install/cache/.bunx-1000/heatpipe@latest/node_modules/heatpipe/heatpipe",
    "/home/me/.cache/pnpm/dlx/abc/node_modules/heatpipe/heatpipe",
    "/tmp/xfs-1a2b/dlx-4242/node_modules/heatpipe/heatpipe",
  ])
    expect([at, isKeptForAWhile(at)]).toEqual([at, true]);
  for (const at of [
    "/home/me/.bun/install/global/node_modules/heatpipe/heatpipe",
    "/home/me/.local/share/mise/installs/node/26.1.0/lib/node_modules/heatpipe/heatpipe",
    "/usr/lib/node_modules/heatpipe/heatpipe",
    "/home/me/code/heatpipe/dist/heatpipe",
  ])
    expect([at, isKeptForAWhile(at)]).toEqual([at, false]);
});
