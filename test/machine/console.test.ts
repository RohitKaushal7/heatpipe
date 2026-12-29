import { expect, test } from "bun:test";
import { startMachine } from "./machine.ts";

// First of all: the machines these tests start are on somebody's laptop, whose desktop has to survive them.

test("a machine for tests can't reach the laptop's own console, terminals or watchdog", async () => {
  const m = await startMachine("console");
  const found = await m.sh(
    "for d in /dev/console /dev/tty[0-9]* /dev/watchdog* /dev/vcs /dev/vcsa; do [ -e $d ] && stat -c '%n %t:%T' $d; done; true",
  );
  const devices = found.split("\n").filter(Boolean);
  expect(devices.length).toBeGreaterThan(3); // (it was looked at)
  expect(devices.filter((d) => !d.endsWith(" 1:3"))).toEqual([]); // 1:3 is /dev/null
}, 60_000);
