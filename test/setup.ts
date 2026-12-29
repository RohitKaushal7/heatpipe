import { afterAll } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Everything the tests make is in one folder, removed when all of them are done. Bun runs a preload's afterAll once, at the
// end; one in a shared file would only run for the first test file, and a process's exit event isn't sent.
const all = mkdtempSync(path.join(realpathSync(tmpdir()), "heatpipe-test-"));
process.env.HEATPIPE_TEST_DIR = all;
// Whoever runs them may have routing switched on in this shell. The tests' own laptops begin without.
for (const name of ["HEATPIPE", "HEATPIPE_KNOWN", "HEATPIPE_KNOWN_BY", "HEATPIPE_OPEN"]) delete process.env[name];
process.env.PATH = (process.env.PATH ?? "")
  .split(":")
  .filter((dir) => !dir.endsWith("/heatpipe/stand-ins"))
  .join(":");
// No test talks to the desktop of whoever runs it, or to their Cloudflare.
process.env.HEATPIPE_WRANGLER = "/no/wrangler/in/tests";
process.env.HEATPIPE_BROWSER = "/no/browser/in/tests";
process.env.HEATPIPE_CLIPBOARD = "";
process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/nowhere";
afterAll(() => rmSync(all, { recursive: true, force: true }));
