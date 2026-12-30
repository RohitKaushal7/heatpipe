import { expect, test } from "bun:test";
import { makeQueue } from "../src/laptop/queue.ts";
import type { Going, Place } from "../src/laptop/room.ts";

// Who stands in the queue, what they are told, and when they go.

const GB = 2 ** 30;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const gb = (n: number, minutes = 5) => ({
  cores: 1,
  ram: n * GB,
  ms: minutes * MINUTE,
  longest: null,
  isKnown: true,
  seat: null,
});

/** A queue for one machine of 8 GB, with a clock that only moves when it is told to. */
function start(o: { cores?: number } = {}) {
  let now = 1_000_000;
  const runs = new Map<string, Going & { from: number }>();
  const places = (): Place[] => [
    {
      ...{ name: "host:desk", cpus: 4, ram: 8 * GB, others: { cores: 0, ram: 0 } },
      runs: [...runs.values()].map((r) => ({ ...r, for: now - r.from })),
    },
  ];
  const queue = makeQueue({ places, now: () => now, label: () => "desk", options: { after: () => 0 } });
  const came: string[] = [];
  const ask = (id: string, ram: number, more: { since?: number; minutes?: number; cores?: number } = {}) => {
    const said: string[] = [];
    const needs = { ...gb(ram, more.minutes), cores: more.cores ?? o.cores ?? 1 };
    const e = { id, since: more.since ?? now, where: () => ({ may: ["host:desk"] }), needs };
    void queue.wait(e, {
      say: (line) => said.push(line),
      take() {
        came.push(id);
        runs.set(id, { needs, has: null, for: 0, from: now });
      },
    });
    return said;
  };
  /** So much time goes by, with a look every half a second. */
  const pass = async (ms: number) => {
    await Bun.sleep(1);
    for (const end = now + ms; now < end; ) {
      now += 500;
      queue.look();
    }
  };
  const ends = async (id: string) => {
    runs.delete(id);
    queue.look();
    await Bun.sleep(1);
  };
  return { queue, came, ask, pass, ends, now: () => now };
}

test("with room a command goes at once and hears nothing", async () => {
  const q = start();
  const said = q.ask("a", 3);
  await q.pass(0);
  expect(q.came).toEqual(["a"]);
  await q.pass(MINUTE);
  expect(said).toEqual([]);
  expect(q.queue.of("a")).toBeNull();
});

test("one that waits is told why, where it stands and for how long: after a second, and once", async () => {
  const q = start();
  q.ask("a", 6);
  const [b, c] = [q.ask("b", 5), q.ask("c", 4)];
  await q.pass(500);
  expect([b, c]).toEqual([[], []]);
  await q.pass(10 * SECOND);
  expect(b).toEqual(["waiting for room on desk: needs about 5 GB, 2 GB free. 1st in line, about 5 min"]);
  expect(c).toEqual(["waiting for room on desk: needs about 4 GB, 2 GB free. 2nd in line, about 10 min"]);
  expect(q.queue.of("c")).toMatchObject({ nth: 2, lacks: "memory", needs: 4 * GB, free: 2 * GB });
  // Its place changes: that is said, though not more often than once a minute.
  await q.ends("a");
  await q.pass(2 * SECOND);
  expect(q.came).toEqual(["a", "b"]);
  expect(c.length).toBe(1);
  await q.pass(50 * SECOND);
  expect(c[1]).toBe("waiting for room on desk: needs about 4 GB, 3 GB free. 1st in line, about 4 min");
  await q.pass(3 * MINUTE);
  expect(c.length).toBe(2);
  await q.ends("b");
  expect(q.came).toEqual(["a", "b", "c"]);
});

test("one that waits for processors, or for its turn, is told that", async () => {
  const q = start({ cores: 4 });
  q.ask("a", 1, { minutes: 0.5 });
  const [b, c] = [q.ask("b", 1), q.ask("c", 1, { cores: 1 })];
  await q.pass(2 * SECOND);
  expect(b).toEqual(["waiting for room on desk: its CPUs are busy. 1st in line, less than a minute"]);
  expect(q.came).toEqual(["a", "c"]);
  await q.pass(2 * MINUTE);
  const d = q.ask("d", 1, { cores: 1 });
  await q.pass(2 * SECOND);
  expect(d).toEqual([expect.stringMatching(/^waiting for its turn on desk\. 2nd in line, about \d min$/)]);
  expect(c).toEqual([]);
});

test("those that come together go by when they first asked, whoever is heard first", async () => {
  const q = start();
  q.ask("late", 5, { since: q.now() - 1000 });
  q.ask("early", 5, { since: q.now() - 9000 }); // (as after a new daemon)
  await q.pass(0);
  expect(q.came).toEqual(["early"]);
});

test("one that leaves makes room in the queue, and isn't given anything", async () => {
  const q = start();
  q.ask("a", 6);
  q.ask("b", 5);
  const c = q.ask("c", 5);
  await q.pass(2 * SECOND);
  q.queue.leave("b");
  expect(q.queue.of("b")).toBeNull();
  await q.pass(MINUTE);
  expect(c.at(-1)).toContain("1st in line");
  await q.ends("a");
  expect(q.came).toEqual(["a", "c"]);
});
