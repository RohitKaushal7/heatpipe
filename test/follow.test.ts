import { expect, test } from "bun:test";
import path from "node:path";
import type { Status } from "../src/laptop/messages.ts";
import { follow } from "../src/status/follow.ts";
import type { Detail } from "../src/status/glance.ts";
import { tempDir } from "./fixtures.ts";
import { FLEETS, pastOf, SECOND, statusOf } from "./fleet.ts";

const NOW = new Date("2027-01-15T16:20:00").getTime();
/** Follows for as many looks as there are answers. Null: there is no daemon. */
async function lines(answers: (Status | null | Error)[]) {
  const [printed, waits, looks]: [Detail[], number[], number[]] = [[], [], []];
  let [i, now] = [0, NOW];
  await follow({
    async status() {
      const got = answers[i++]!;
      if (got instanceof Error) throw got;
      return got;
    },
    past: (since) => {
      looks.push(since);
      return pastOf(FLEETS.none, NOW);
    },
    month: async () => [{ account: "work", spent: 1, limit: 50 }],
    print: (line) => void printed.push(JSON.parse(line)),
    now: () => now,
    isOver: () => i >= answers.length,
    async sleep(ms) {
      waits.push(ms);
      now += ms;
    },
  });
  return { printed, waits, looks };
}

test("a line comes when something has changed, and none while nothing has", async () => {
  const idle = (now: number) => statusOf(FLEETS.none, now);
  const { printed, waits, looks } = await lines([idle(NOW), idle(NOW + 9), idle(NOW), statusOf(FLEETS.one, NOW), null]);
  expect(printed.map((d) => d.glance.state)).toEqual(["none", "running", "none"]);
  // Nothing up: it looks less often. And the record is only read when it can have changed.
  expect(waits).toEqual([2 * SECOND, 2 * SECOND, 2 * SECOND, SECOND, 2 * SECOND]);
  expect(looks).toHaveLength(3);
});

test("the record is read again every minute, for the day's row", async () => {
  const { looks } = await lines(Array.from({ length: 40 }, () => statusOf(FLEETS.none, NOW)));
  expect(looks).toHaveLength(2);
});

test("a daemon that fails to answer is one that isn't there, and the next look may find it", async () => {
  const { printed } = await lines([statusOf(FLEETS.one, NOW), new Error("ended"), statusOf(FLEETS.one, NOW)]);
  expect(printed.map((d) => d.glance.state)).toEqual(["running", "none", "running"]);
});

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");
test("--follow starts no daemon, and ends with whoever started it", async () => {
  const dir = await tempDir();
  const env = { ...process.env, HEATPIPE_STATE: dir, HEATPIPE_CONFIG: dir, HEATPIPE_SOCKETS: path.join(dir, "s") };
  // A shell in between that is killed: nobody is left to read.
  const sh = Bun.spawn(["sh", "-c", `bun ${CLI} status --follow & echo $!; wait`], { env, stdout: "pipe" });
  const reader = sh.stdout.getReader();
  let text = "";
  while (text.split("\n").length < 3) text += Buffer.from((await reader.read()).value!).toString();
  const [pid, first] = text.split("\n");
  expect((JSON.parse(first!) as Detail).glance.state).toBe("none");
  const there = () => Bun.spawnSync(["kill", "-0", pid!]).exitCode === 0;
  expect(there()).toBe(true);
  expect(Bun.spawnSync(["ls", path.join(dir, "s")]).stdout.toString()).not.toContain("daemon.sock");
  sh.kill("SIGKILL");
  for (let i = 0; i < 100 && there(); i++) await Bun.sleep(100);
  expect(there()).toBe(false);
}, 20_000);
