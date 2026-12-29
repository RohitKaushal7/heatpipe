import { expect, test } from "bun:test";
import path from "node:path";
import { tempDir } from "./fixtures.ts";

const SRC = path.resolve(import.meta.dir, "../src");

test("a program that only uses parts of heatpipe starts heatpipe as the daemon, never itself", async () => {
  // Otherwise that program is started as the daemon, asks for one too, starts itself again, and so on until the memory is full.
  const dir = await tempDir({
    "other.ts": `import { ownCommand } from ${JSON.stringify(path.join(SRC, "laptop/version.ts"))};\nconsole.log(JSON.stringify(ownCommand()));\n`,
  });
  const r = Bun.spawnSync([process.execPath, path.join(dir, "other.ts")]);
  expect(JSON.parse(r.stdout.toString())).toEqual([process.execPath, path.join(SRC, "cli.ts")]);
});
