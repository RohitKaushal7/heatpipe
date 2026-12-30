import { expect, test } from "bun:test";
import type { MinuteRow, Past, PastMachine } from "../src/laptop/db.ts";
import type { Status } from "../src/laptop/messages.ts";
import { detail, glance, steady } from "../src/status/glance.ts";
import { STEPS, today } from "../src/status/past.ts";
import { FLEETS, HOUR, MINUTE, pastOf, SECOND, statusOf } from "./fleet.ts";

const NOW = new Date("2027-01-15T16:20:00").getTime();
const NONE: Past = { machines: [], runs: [], minutes: [], routing: [], images: [] };
const of = (boxes: (typeof FLEETS)["one"], o: Partial<Status> = {}) => glance(statusOf(boxes, NOW, o), NOW);

test("nothing up is said in as many words, with nothing that changes by itself", () => {
  const none = {
    v: 1,
    state: "none",
    machines: 0,
    heat: [],
    first: null,
    more: 0,
    waiting: 0,
    goesAt: null,
    needs: null,
  };
  expect(of(FLEETS.none)).toEqual(none as ReturnType<typeof glance>);
  expect(glance(statusOf([], NOW + 5000), NOW + 5000)).toEqual(of(FLEETS.none));
});

test("the six cores of the mark are a sixth each of all cores there are", () => {
  const [k3] = FLEETS.one;
  const g = of([{ ...k3!, cpus: 12, runs: [{ ...k3!.runs![0]!, cores: 4, on: [0, 1, 2, 3] }] }]);
  expect(g.state).toBe("running");
  expect(g.heat).toEqual([100, 100, 1, 1, 1, 1]); // (a machine of its own takes a little too)
  // Fewer cores than six: each is seen all the same.
  const small = of([{ ...k3!, cpus: 2, runs: [{ ...k3!.runs![0]!, cores: 1, on: [1] }] }]);
  expect(small.heat).toEqual([1, 1, 1, 100, 100, 100]);
});

test("of several machines the most pressing says how it is: trouble, running, starting, idle", () => {
  const [k3, fresh] = FLEETS.three;
  const idle = { ...FLEETS.seven.at(-1)! };
  expect(of([idle]).state).toBe("idle");
  expect(of([idle, fresh!]).state).toBe("starting");
  expect(of([idle, fresh!, k3!]).state).toBe("running");
  const refused = statusOf([k3!], NOW);
  const account = refused.accounts[0]!;
  if (!("error" in account)) account.needsYou.push("heatpipe-kvqmna can't be deleted: no.");
  const g = glance(refused, NOW);
  expect([g.state, g.needs]).toEqual(["trouble", "heatpipe-kvqmna can't be deleted: no."]);
  // A base that can't be built costs nothing and stops nobody: the page says it, the bar doesn't go red.
  expect(of([k3!], { broken: [{ project: "shop-0123abcd", error: "no" }] }).state).toBe("running");
});

test("an idle machine says when it goes, and one that runs something doesn't", () => {
  const idle = FLEETS.seven.at(-1)!;
  expect(of([idle]).goesAt).toBe(NOW + 4 * MINUTE);
  expect(of([idle, FLEETS.one[0]!]).goesAt).toBeNull();
});

test("one command is named, short, and the others are counted", () => {
  const g = of(FLEETS.three);
  expect([g.machines, g.more]).toEqual([3, 4]);
  expect(g.first).toEqual({ command: "python train.py --epochs 3", at: NOW - 108 * SECOND, waits: false });
  // How many wait for room on a full machine is told apart from what else there is.
  expect([of(FLEETS.three).waiting, of(FLEETS.full).waiting, of(FLEETS.full).more]).toEqual([0, 3, 4]);
  expect(of([FLEETS.three[1]!]).first).toEqual({ command: "go test ./...", at: NOW - 11 * SECOND, waits: true });
  const long = statusOf(FLEETS.one, NOW);
  long.running = [{ ...long.running[0]!, command: `bash -c export A=1; pnpm test ${"x".repeat(500)}\u001b[31m\nmore` }];
  const { command } = glance(long, NOW).first!;
  expect(command).toStartWith("pnpm test xx");
  expect(command.length).toBeLessThanOrEqual(80);
});

test("a machine of one's own is always there, so it only counts while something runs on it", () => {
  const own = FLEETS.three[2]!;
  expect(of([own])).toMatchObject({ state: "running", machines: 1 });
  expect(of([{ ...own, runs: [] }])).toEqual(of(FLEETS.none));
});

test("a machine that is saved, or can't be reached, isn't at work", () => {
  const [k3] = FLEETS.one;
  expect(of([{ ...k3!, runs: [], state: "saving" }])).toMatchObject({ state: "idle", heat: [], goesAt: null });
  expect(of([{ ...k3!, runs: [], silentFor: 9000 }])).toMatchObject({ state: "idle", heat: [], goesAt: null });
  // One that builds a base is, though no command runs.
  expect(of([{ ...k3!, runs: [], building: true }])).toMatchObject({ state: "running", first: null });
});

const machine = (name: string, from: string, to: string | null, cpus = 16): PastMachine => ({
  ...{ name, account: "work", size: "c-16", price: 0.5, madeAt: clock(from), readyAt: clock(from), cpus },
  ...{ goneAt: to === null ? null : clock(to), why: null, from: "image", memory: null },
});
const clock = (hhmm: string) => new Date(`2027-01-15T${hhmm}:00`).getTime();
const minute = (name: string, at: string, cores: number): MinuteRow => ({
  ...{ machine: name, at: clock(at), cores, most: cores, ram: 0 },
});
/** Which steps say what, as from-to:value. */
const spans = (steps: number[]) => {
  const all: string[] = [];
  let from = 0;
  for (let i = 1; i <= steps.length; i++)
    if (steps[i] !== steps[from]) {
      if (steps[from] !== -1) all.push(`${from}-${i - 1}:${steps[from]}`);
      from = i;
    }
  return all;
};

test("today: a step for every five minutes, from midnight to now, with the busiest moment in it", () => {
  const p: Past = {
    ...NONE,
    machines: [machine("a", "10:00", "10:20"), machine("b", "16:10", null)],
    minutes: [{ ...minute("a", "10:06", 1), most: 8 }, minute("a", "10:07", 2), minute("b", "16:11", 16)],
  };
  const t = today(p, NOW);
  expect(STEPS).toBe(288);
  expect(t.steps).toHaveLength(16 * 12 + 4 + 1); // (up to the one that 16:20 begins)
  expect(spans(t.steps)).toEqual(["120-120:0", "121-121:50", "122-123:0", "194-194:100", "195-196:0"]);
  expect(t.from).toBe(clock("00:00"));
  expect(t.upMs).toBe(30 * MINUTE);
});

test("today: two machines at once are one, as large as both, and yesterday's end counts from midnight", () => {
  const p: Past = {
    ...NONE,
    machines: [
      { ...machine("a", "00:00", "00:10"), madeAt: clock("00:00") - HOUR },
      machine("b", "00:00", "00:10"),
      { ...machine("c", "00:00", "00:00"), madeAt: clock("00:00") - 3 * HOUR, goneAt: clock("00:00") - HOUR },
    ],
    minutes: [minute("a", "00:01", 16), minute("b", "00:01", 0)],
  };
  const t = today(p, NOW);
  expect(spans(t.steps)).toEqual(["0-0:50", "1-1:0"]);
  expect(t.upMs).toBe(10 * MINUTE);
});

test("today: one with as many cores as nobody knows goes by the most it ever used", () => {
  const p: Past = {
    ...NONE,
    machines: [{ ...machine("a", "10:00", "10:10"), cpus: null }],
    minutes: [minute("a", "10:01", 4), minute("a", "10:06", 8)],
  };
  expect(spans(today(p, NOW).steps)).toEqual(["120-120:50", "121-121:100"]);
  expect(today(NONE, NOW).steps.every((s) => s === -1)).toBe(true);
});

test("the panel gets each machine with its commands, today, the last that ended, and the month", () => {
  const p = pastOf(FLEETS.three, NOW);
  const d = detail(statusOf(FLEETS.three, NOW), p, [{ account: "work", spent: 20.807, limit: 50 }], NOW);
  expect(d.machines.map((m) => [m.short, m.state, m.own, m.runs.map((r) => r.command)])).toEqual([
    ["kvqmna", "up", false, ["ffmpeg -i take-4.mov -preset slow out.mp4", "cargo build --release", "pnpm test packages/web"]], // biome-ignore format: a line
    ["xhdwtr", "starting", false, ["go test ./..."]],
    ["attic", "up", true, ["python train.py --epochs 3"]],
  ]);
  const [k3, fresh, own] = d.machines;
  expect(k3!.cores).toHaveLength(16);
  expect(k3!.cores.every((c) => Number.isInteger(c) && c >= 0 && c <= 100)).toBe(true);
  expect(k3!.runs[1]).toMatchObject({ id: "7be2f4", project: "engine", cores: 6.6, waits: null });
  expect(k3!.dollars).toBeCloseTo((0.5 * 226) / 3600, 3);
  expect([fresh!.cores, fresh!.runs[0]!.waits, fresh!.runs[0]!.id]).toEqual([[], "machine", null]);
  expect([own!.dollars, own!.madeAt]).toEqual([null, null]);
  expect(d.last).toHaveLength(3);
  expect(d.last.every((r) => r.ms > 0)).toBe(true);
  expect(d.month).toEqual([{ account: "work", spent: 20.81, limit: 50 }]);
  expect(d.today.steps.length).toBeGreaterThan(100);
  expect(d.glance).toEqual(of(FLEETS.three));
});

test("each machine says whose account it is in, however heatpipe knows of it", () => {
  const p = pastOf(FLEETS.three, NOW);
  const whose = (s: Status | null, past = p) => detail(s, past, [], NOW).machines.map((m) => [m.short, m.account]);
  const s = statusOf(FLEETS.three, NOW);
  const [work] = s.accounts;
  const [k3, fresh] = "error" in work! ? [] : work!.machines;
  s.accounts = [
    { ...work!, machines: [k3!] },
    { ...work!, account: "home", machines: [fresh!] },
  ] as Status["accounts"];
  s.waiting = s.waiting!.map((w) => ({ ...w, account: "home" }));
  expect(whose(s)).toEqual([["kvqmna", "work"], ["xhdwtr", "home"], ["attic", "mine"]]); // biome-ignore format: a line
  // One that was asked for and isn't there yet: the account it will be in.
  const asked = statusOf(FLEETS.none, NOW);
  const wait = {
    command: "go test ./...",
    project: "ledger-0123abcd",
    machine: null,
    for: SECOND,
    why: "machine" as const,
  };
  asked.waiting = [{ ...wait, account: "home" }];
  expect(whose(asked)).toEqual([["a new machine", "home"]]);
  // Without a daemon, or with an account that can't be asked, the record knows.
  expect(whose(null)).toContainEqual(["kvqmna", "work"]);
  const silent = statusOf(FLEETS.one, NOW, { accounts: [{ account: "work", error: "no answer" }] });
  expect(whose(silent)).toEqual([["kvqmna", "work"]]);
  silent.running = [{ ...silent.running[0]!, machine: "heatpipe-zzzzzz" }, { ...silent.running[0]!, machine: "host:mine:attic" }]; // biome-ignore format: a line
  expect(whose(silent)).toEqual([["zzzzzz", null], ["attic", "mine"]]); // biome-ignore format: a line
});

test("without a daemon the panel goes by the record alone", () => {
  const p = pastOf([], NOW);
  const d = detail(null, p, [], NOW);
  expect([d.glance.state, d.silent, d.machines, d.month, d.needs]).toEqual(["none", false, [], [], []]);
  expect(d.last).toHaveLength(3);
  // One that is up all the same costs money, so it isn't kept quiet.
  const left = detail(null, pastOf(FLEETS.one, NOW), [], NOW);
  expect([left.silent, left.glance.machines, left.machines[0]!.short, left.machines[0]!.cores]).toEqual([true, 1, "kvqmna", []]); // biome-ignore format: a line
});

test("what ran on the laptop isn't among the last, and a machine's own trouble is told in full", () => {
  const p = pastOf([], NOW);
  for (const r of p.runs) r.machine = "here";
  const s = statusOf([], NOW, { broken: [{ project: "shop-0123abcd", error: "no" }] });
  const d = detail(s, p, [], NOW);
  expect(d.last).toEqual([]);
  expect(d.needs).toEqual(["the base of shop can't be built, so heatpipe uses an older one or none: no"]);
});

test("what the month has cost is told for each account, in the order they are tried", () => {
  const month = [{ account: "work", spent: 20.807, limit: 50 }, { account: "home", spent: 9, limit: 10 }]; // biome-ignore format: a line
  expect(detail(null, NONE, month, NOW).month).toEqual([{ account: "work", spent: 20.81, limit: 50 }, month[1]!]);
  expect(detail(null, NONE, [], NOW).month).toEqual([]);
});

test("times that differ by a little only because they were worked out anew stay as they were", () => {
  const before = { goesAt: NOW, runs: [{ at: NOW, id: "a", cores: 1 }], n: 5, gone: null };
  expect(steady({ goesAt: NOW + 900, runs: [{ at: NOW - 3, id: "a", cores: 2 }], n: 6, gone: null }, before)).toEqual({
    ...{ goesAt: NOW, runs: [{ at: NOW, id: "a", cores: 2 }], n: 6, gone: null },
  });
  expect(steady({ goesAt: NOW + 5000, runs: [], n: 5, gone: NOW }, before)).toEqual({
    ...{ goesAt: NOW + 5000, runs: [], n: 5, gone: NOW },
  });
  expect(steady({ a: 1 }, null)).toEqual({ a: 1 });
});
