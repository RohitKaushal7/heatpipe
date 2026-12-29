import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import type { DropletHost } from "../cloud/fake.ts";
import { inWindow } from "../window.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";

// The status page with a machine: what one types into it happens there.

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
let host: DropletHost;
const windows: ReturnType<typeof inWindow>[] = [];
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  for (const w of windows) w.proc.kill("SIGKILL");
  await closeCloudy();
  await host?.removeAll();
});
function page(s: Cloudy) {
  const w = inWindow(["bun", CLI, "status"], { cols: 123, rows: 38, env: s.l.env, cwd: s.dir });
  windows.push(w);
  return w;
}
const start = () => cloudy(host, { saves: false, times: { here: 300, unanswered: 1000, unknown: 1000 } });

test.concurrent("x and y stop the run, x and another key don't, and Enter shows what it prints as it prints it", async () => {
  const s = await start();
  const r = await s.l.start(s.dir, "echo first; sleep 4; echo second; sleep 60");
  await r.until("first");
  const w = page(s);
  await w.until("1 run on 1 machine");
  await w.until(/\d+ of \d+ cores/); // (what the machine says of itself)
  w.type("j\r");
  await w.until((screen) => /Output of sh -c/.test(screen) && /\n {4}first\n/.test(screen));
  expect(w.screen()).not.toMatch(/\n {4}second\n/);
  await w.until(/\n {4}first\n {4}second\n/);
  w.type("x");
  await w.until('Stop "sh -c echo first;');
  w.type("n");
  await w.until("x stop it");
  await Bun.sleep(700);
  expect(r.proc.exitCode).toBeNull();
  w.type("xy");
  expect((await r.end()).code).toBe(143);
  await w.until("Nothing runs");
  w.type("q");
  expect(await w.ends()).toBe(0);
}, 60_000);

test.concurrent("d and y delete the machine, and only that one", async () => {
  const s = await start();
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  const [name] = s.names();
  s.fake.plant({ name: "somebody-elses", tags: ["production"] });
  s.fake.plant({ name: "heatpipe-strayy", tags: ["heatpipe", `heatpipe-${await s.l.id()}`] });
  const w = page(s);
  // One that isn't in the record is named with what to type, and isn't among the machines.
  await w.until("heatpipe down heatpipe-strayy");
  w.type("2");
  await w.until("d delete it");
  expect(w.screen()).not.toContain("strayy");
  w.type("d");
  await w.until(`Delete ${name}?`);
  w.type("n");
  await w.until("d delete it");
  expect(s.names()).toContain(name!);
  w.type("dy");
  await w.until(new RegExp(`${name} is (being )?deleted`), 20_000);
  for (let i = 0; i < 200 && s.names().includes(name!); i++) await Bun.sleep(50);
  expect(s.names().toSorted()).toEqual(["heatpipe-strayy", "somebody-elses"]);
  await w.until(`${name} was deleted by hand`);
  w.type("q");
  expect(await w.ends()).toBe(0);
}, 60_000);

test.concurrent("s opens a shell in the folder that a failed run left", async () => {
  const s = await start();
  const failed = await s.l.heatpipe(s.dir, ["run", "--keep", "--", "sh", "-c", "echo made > made.txt; exit 3"]);
  expect(failed.code).toBe(3);
  const w = page(s);
  await w.until("held for a look");
  w.type("j");
  await w.until("s shell in its folder");
  w.type("s");
  await w.until(/^hp@.*\$$/m, 15_000); // (its prompt)
  w.type("cat made.txt; exit 7\r");
  expect(await w.ends(15_000)).toBe(7);
  expect(w.bytes()).toMatch(/[\r\n]made\r?\n/);
}, 60_000);
