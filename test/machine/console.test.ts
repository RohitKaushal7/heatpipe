import { afterAll, beforeAll, expect, test } from "bun:test";
import type { DropletHost } from "../cloud/fake.ts";
import { dockerDroplets, droplet } from "./droplets.ts";
import { startMachine } from "./machine.ts";

// First of all: the machines these tests start are on somebody's laptop, whose desktop has to survive them. And so does the desktop that
// somebody has heatpipe on.

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(() => host?.removeAll());

const DEVICES =
  "for d in /dev/console /dev/tty[0-9]* /dev/watchdog* /dev/vcs /dev/vcsa; do [ -e $d ] && stat -c '%n %t:%T' $d; done; true";

test("a cloud's machine for tests can't reach the laptop's own console, terminals or watchdog", async () => {
  const devices = (await (await droplet(host)).sh(DEVICES)).split("\n").filter(Boolean);
  expect(devices.length).toBeGreaterThan(3); // (it was looked at)
  expect(devices.filter((d) => !d.endsWith(" 1:3"))).toEqual([]); // 1:3 is /dev/null
}, 60_000);

test("heatpipe's container on a machine of one's own has none of its devices at all, but what files are mounted by", async () => {
  const m = await startMachine("console");
  expect(await m.sh(DEVICES)).toBe("");
  const all = (await m.sh("find /dev -type b -o -type c")).split("\n");
  const known = /^\/dev\/(loop\d+|loop-control|null|zero|full|random|urandom|tty|ptmx|pts\/(ptmx|\d+))$/;
  expect(all.filter((d) => !known.test(d))).toEqual([]);
}, 60_000);
