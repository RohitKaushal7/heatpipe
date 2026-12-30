import { expect, test } from "bun:test";
import type { Past } from "../src/laptop/db.ts";
import type { Status } from "../src/laptop/messages.ts";
import { C, heat } from "../src/status/colors.ts";
import { degreesOf } from "../src/status/laptop.ts";
import { drawNow } from "../src/status/now.ts";
import { dayStarts } from "../src/status/past.ts";
import { firstView, press, type Spot, type View } from "../src/status/view.ts";
import { nowView } from "../src/status/views.ts";
import { type Box, DAY, FLEETS, inTwo, MINUTE, pastOf, SECOND, statusOf } from "./fleet.ts";
import { SIZES, type TestSheet, testSheet } from "./sheet.ts";

/** A Tuesday afternoon. */
const NOW = new Date("2027-01-12T16:20:00").getTime();
const WIDE = [123, 38] as const;
const EMPTY: Past = { machines: [], runs: [], minutes: [], routing: [], images: [] };

type Options = {
  size?: readonly [number, number];
  view?: Partial<View>;
  status?: Partial<Status>;
  past?: Past;
  output?: string[] | null;
  heardAgo?: number;
};
function draw(boxes: Box[], o: Options = {}): { s: TestSheet; spots: Spot[] } {
  const s = testSheet(...(o.size ?? WIDE));
  const { heardAgo = 300 } = o;
  const n = nowView(statusOf(boxes, NOW, o.status), o.past ?? pastOf(boxes, NOW), NOW - heardAgo, 47, null, 8);
  const spots = drawNow(s, { ...firstView(NOW - 60_000), ...o.view }, n, o.output ?? null, NOW);
  return { s, spots };
}
const rowOf = (s: TestSheet, text: string) => s.find(text)?.y ?? raise(`"${text}" isn't there:\n${s}`);
function raise(message: string): never {
  throw new Error(message);
}

for (const size of SIZES)
  for (const [name, boxes] of Object.entries(FLEETS))
    test(`${name} at ${size.join(" by ")}`, () => {
      const { s } = draw(boxes, { size });
      expect(s.toString()).toMatchSnapshot();
      expect(s.toString()).not.toMatch(/NaN|undefined|null|Infinity/);
    });

test("nothing ever: it says how to begin, at every size", () => {
  for (const size of SIZES) {
    const { s } = draw([], { size, past: EMPTY, status: { accounts: [] } });
    expect(s.toString()).toContain("Nothing has run yet");
    expect(s.toString()).toContain("heatpipe run -- ");
  }
});

test("with several accounts each machine says whose it is, with room for graphs and without", () => {
  for (const size of SIZES)
    for (const boxes of [FLEETS.three, FLEETS.seven]) {
      const status = inTwo(statusOf(boxes, NOW), ["heatpipe-xhdwtr"]);
      const lines = draw(boxes, { size, status }).s.lines();
      const of = (name: string) => lines.find((l) => l.includes(`${name} `));
      if (size[0] >= 90 || of("xhdwtr")?.includes("starting,")) {
        expect(of("xhdwtr")).toMatch(/xhdwtr +rohit(kaushal7|\w*…)/);
        expect(of("kvqmna")).toMatch(/kvqmna +work /);
      }
      expect(of("xhdwtr") ?? "starting").toContain("starting");
    }
  expect(draw(FLEETS.three).s.toString()).not.toContain("kvqmna  work");
  // One that is only asked for: the account it will be in.
  const none = inTwo(statusOf(FLEETS.none, NOW), []);
  const waiting = [{ command: "go test", project: "ledger-0123abcd", account: "rohitkaushal7", machine: null, for: SECOND, why: "machine" as const }]; // biome-ignore format: a line
  expect(draw([], { status: { ...none, waiting } }).s.toString()).toContain("a new machine  rohitkaushal7  starting");
});

test("a command hangs from the machine it is on", () => {
  for (const size of SIZES)
    for (const boxes of [FLEETS.three, FLEETS.one]) {
      const { s } = draw(boxes, { size });
      const heads = boxes.map((b) => rowOf(s, b.name.replace("heatpipe-", "")));
      expect(heads).toEqual(heads.toSorted((a, b) => a - b));
      for (const [i, b] of boxes.entries())
        for (const { command } of [...(b.runs ?? []), ...(b.waits ?? [])]) {
          const y = rowOf(s, command.slice(0, 12));
          expect(y).toBeGreaterThan(heads[i]!);
          expect(y).toBeLessThan(heads[i + 1] ?? rowOf(s, "Finished"));
        }
    }
});

test("what waits says what for", () => {
  const waits = (why: "machine" | "base", box: Partial<Box>) =>
    draw(
      [{ ...FLEETS.one[0]!, runs: [], waits: [{ command: "go test", project: "ledger", for: 5000, why }], ...box }],
      { size: [97, 29] },
    );
  expect(
    waits("machine", { state: "starting" }).s.lines()[rowOf(waits("machine", { state: "starting" }).s, "go test")],
  ).toContain("waits for the machine");
  expect(waits("base", {}).s.toString()).toContain("waits for the packages");
  // Asked for a moment ago: there is no machine in the record yet.
  const { s } = draw([], {
    status: {
      waiting: [
        { command: "go test", project: "p-0123abcd", account: "work", machine: null, for: 900, why: "machine" },
      ],
    },
  });
  expect(rowOf(s, "go test")).toBe(rowOf(s, "a new machine") + 3);
  // It has its machine, and is being sent there.
  const sent = draw(FLEETS.one, {
    status: {
      waiting: [
        {
          command: "go vet",
          project: "p-0123abcd",
          account: "work",
          machine: "heatpipe-kvqmna",
          for: 900,
          why: "machine",
        },
      ],
    },
  });
  expect(sent.s.lines()[rowOf(sent.s, "go vet")]).toContain("on its way");
});

test("what waits for room is a list of its own, in its order, with what each needs and when it should start", () => {
  for (const size of SIZES) {
    const { s, spots } = draw(FLEETS.full, { size });
    const [title, first, second, third] = ["Waiting for room", "packages/reel", "cargo build", "bun run render"].map(
      (t) => rowOf(s, t),
    ) as [number, number, number, number];
    expect([first, second, third]).toEqual([title + 1, title + 2, title + 3]);
    expect(title).toBeGreaterThan(rowOf(s, "● pnpm test packages/co"));
    expect(rowOf(s, "Finished")).toBeGreaterThan(third);
    const line = (y: number) => s.lines()[y]!.trimEnd();
    expect(line(title)).toMatch(/needs .*starts$/);
    expect(line(first)).toMatch(/◌ pnpm test packages\/reel .*shop .*13\.0 GB +~30 s$/);
    expect(line(second)).toMatch(/9\.2 GB +~4 min$/);
    expect(line(third)).toMatch(/8\.0 GB$/); // (nobody can tell)
    expect(s.lines()[3]).toContain("2 runs on 1 machine   3 wait for room");
    // They can be chosen like all others, and don't hang from the machine.
    expect(spots.filter((x) => "run" in x.is && x.y >= first && x.y <= third).length).toBe(3);
    expect(line(first)).not.toMatch(/[│╰]/);
  }
  const wide = draw(FLEETS.full, { size: [123, 38] }).s;
  expect(wide.lines()[rowOf(wide, "packages/reel")]).toContain("for CPUs");
  expect(wide.lines()[rowOf(wide, "cargo build")]).toContain("for memory");
  expect(wide.lines()[rowOf(wide, "bun run render")]).toContain("for its turn");
  // The numbers are above one another, with those of the commands that run and that are over.
  const ends = (y: number) => /^.*? GB/.exec(wide.lines()[y]!)![0].length;
  expect(ends(rowOf(wide, "packages/reel"))).toBe(ends(rowOf(wide, "● pnpm test packages/pl")));
});

test("a long queue, and a small window: the queue gives way before what runs does, and says how many there are more", () => {
  const long = { ...FLEETS.full[0]!, queue: Array.from({ length: 30 }, (_, i) => ({ ...FLEETS.full[0]!.queue![0]!, command: `job ${i}` })) }; // biome-ignore format: a line
  for (const size of SIZES)
    for (const boxes of [[long], [long, ...FLEETS.three.slice(1)]]) {
      const { s } = draw(boxes, { size });
      for (const text of ["● pnpm test packages/pl", "● pnpm test packages/co"]) rowOf(s, text);
      const shown = s.lines().filter((l) => /◌ job \d+ /.test(l)).length;
      expect(shown).toBeGreaterThan(0);
      expect(s.toString()).toContain(`and ${30 - shown} more`);
      expect(s.lines()[rowOf(s, "◌ job 0 ") - 1]).toContain("Waiting for room");
    }
  const runs = Array.from({ length: 14 }, (_, i) => ({
    ...FLEETS.one[0]!.runs![0]!,
    id: `m${i}`,
    command: `run ${i}`,
  }));
  const { s } = draw([{ ...long, runs }], { size: [80, 24] });
  expect(s.lines().filter((l) => /● run \d+ /.test(l)).length).toBeGreaterThan(9);
  expect(s.lines()[3]).toContain("30 wait for room");
});

test("a run that was told to use fewer CPUs says so: while it waits, while it runs, and when it is over", () => {
  const [full] = FLEETS.full;
  const [run, other] = full!.runs!;
  const queue = [{ ...full!.queue![0]!, cpus: 1 }, full!.queue![1]!];
  const box: Box = { ...full!, runs: [{ ...run!, cpus: 8 }, other!], queue };
  const past = pastOf([box], NOW);
  const last = past.runs.filter((r) => r.endedAt !== null).toSorted((a, b) => b.endedAt! - a.endedAt!)[0]!;
  last.cpus = 4;
  for (const size of SIZES) {
    const { s } = draw([box], { size, past });
    const line = (mark: string) => s.lines().find((l) => l.includes(`${mark} pnpm`))!;
    expect(line("●")).toMatch(/● pnpm test \S+ {2}--cpus 8 /);
    expect(line("◌")).toMatch(/◌ pnpm test \S+ {2}--cpus 1 {2}/);
    expect(line("✓")).toMatch(/✓ pnpm test \S+ {2}--cpus 4 {2}/);
    const at = s.find("--cpus 8")!;
    expect(s.at(at.x, at.y).fg).toBe(C.dim);
    expect(s.toString().match(/--cpus/g)?.length).toBe(3); // (and all others say nothing)
  }
});

test("an extra machine says that it is one", () => {
  const { s } = draw([FLEETS.full[0]!, { ...FLEETS.seven.at(-1)!, extra: true }]);
  expect(s.lines()[rowOf(s, "mjgvcd")]).toMatch(/heatpipe-mjgvcd {2}c-4, extra {2}idle, deleted in/);
  expect(s.lines()[rowOf(s, "kvqmna")]).not.toContain("extra");
});

test("the minutes above the graphs have a space between them at any width", () => {
  for (let width = 80; width <= 180; width++) {
    const lines = draw(FLEETS.one, { size: [width, 38] }).s.lines();
    const line = lines.find((l) => l.trimEnd().endsWith("now"));
    if (line) expect([width, line.trim()]).toEqual([width, expect.stringMatching(/((2 min +)?1 min +)?now$/)]);
    expect([width, line ?? ""]).toEqual([width, expect.not.stringContaining("minow")]);
  }
});

test("machines lose their graphs before they lose the gap between them", () => {
  /** Lines from one machine's name to the next one's, less its commands. */
  const shape = (n: number, height: number) => {
    const boxes = Array.from(
      { length: n },
      (_, i): Box => ({ ...FLEETS.one[0]!, name: `heatpipe-box${"abcdefgh"[i]}`, runs: [] }),
    );
    const { s } = draw(boxes, { size: [123, height] });
    return [s.toString().includes("cpu"), rowOf(s, "boxb") - rowOf(s, "boxa")];
  };
  // Three lines each and two between, then one between, then a line each, then none between.
  expect([shape(3, 38), shape(3, 27), shape(3, 25)]).toEqual([
    [true, 5],
    [true, 4],
    [false, 2],
  ]);
  expect([shape(5, 38), shape(5, 28), shape(5, 24)]).toEqual([
    [true, 4],
    [false, 2],
    [false, 1],
  ]);
});

/** How many cells a machine's cores take on their first line. */
function coresOf(boxes: Box[], name: string, size?: readonly [number, number]): number {
  const { spots } = draw(boxes, { size });
  const its = spots.filter((x) => "core" in x.is && x.is.core[0].includes(name));
  const y = Math.min(...its.map((x) => x.y));
  const line = its.filter((x) => x.y === y);
  return Math.max(...line.map((x) => x.x + x.w)) - Math.min(...line.map((x) => x.x));
}
test("a bigger machine is a wider block, and all have one scale", () => {
  const box = (name: string, cpus: number): Box => ({ ...FLEETS.one[0]!, name, cpus, runs: [] });
  const two = [box("small", 8), box("large", 16)];
  expect([coresOf(two, "small"), coresOf(two, "large")]).toEqual([11, 23]);
  const some = [box("small", 8), box("large", 48)];
  expect([coresOf(some, "small"), coresOf(some, "large")]).toEqual([4, 24]);
  // With a line each: two cores to a letter.
  const many = [...some, ...Array.from({ length: 5 }, (_, i) => box(`other${i}`, 16))];
  expect([
    coresOf(many, "small", [123, 24]),
    coresOf(many, "large", [123, 24]),
    coresOf(many, "other1", [123, 24]),
  ]).toEqual([4, 24, 8]);
  // Over 48 cores one square stands for several, on every machine.
  const huge = [box("small", 8), box("large", 192)];
  expect([coresOf(huge, "small"), coresOf(huge, "large")]).toEqual([1, 24]);
});

test("a chosen run lights its own cores, and everything else steps back", () => {
  const { s, spots } = draw(FLEETS.one, { view: { run: "12d5c9" } });
  const coldest = heat(0.33);
  const isLit = (core: number) => {
    const at = spots.find((x) => "core" in x.is && x.is.core[1] === core)!;
    return bright(s.at(at.x, at.y).bg) > bright(coldest);
  };
  const lit = Array.from({ length: 16 }, (_, i) => i).filter(isLit);
  expect(lit).toEqual([2, 3, 6, 7, 10]);
  const y = rowOf(s, "pnpm test packages/web");
  expect([s.at(26, y).char, s.at(40, y).bg]).toEqual(["›", C.chosen]);
  // Without one, those that work are lit.
  const all = draw(FLEETS.one);
  const five = all.spots.find((x) => "core" in x.is && x.is.core[1] === 5)!;
  expect(bright(all.s.at(five.x, five.y).bg)).toBeGreaterThan(bright(coldest));
});
const bright = (hex: string) => [1, 3, 5].reduce((sum, i) => sum + Number.parseInt(hex.slice(i, i + 2), 16), 0);

test("what needs you is at the top, in red, above the machines", () => {
  const account = statusOf(FLEETS.one, NOW).accounts[0]!;
  const watcher = { url: "", ok: false, message: "it says 403", askedAt: 0 };
  const status: Partial<Status> = {
    accounts: [
      { ...account, watcher, needsYou: ["heatpipe-kvqmna can't be managed: no token", "heatpipe-kvqmna can't be deleted: forbidden", "heatpipe-stray has this laptop's tag, but isn't in the record. To delete it: heatpipe down heatpipe-stray"] } as Status["accounts"][number], // biome-ignore format: a line
      { account: "config.toml", error: "keep_output should be true or false" },
    ],
    broken: [{ project: "shop-0123abcd", error: "x\nthe registry is down" }],
  };
  const wants = ["config.toml: keep_output", "can't be managed", "can't be deleted", "isn't in the record", "the watcher doesn't work: it says 403", "the base of shop can't be built"]; // biome-ignore format: a line
  const { s } = draw(FLEETS.one, { status, size: [180, 50] });
  for (const want of wants) {
    const at = s.find(want)!;
    expect(at.y).toBeLessThan(rowOf(s, "kvqmna  c-16"));
    expect(s.at(at.x, at.y).fg).toBe(C.bad);
  }
  for (const size of SIZES) {
    const small = draw(FLEETS.one, { status, size }).s;
    expect(small.toString()).toContain("config.toml: keep_output");
    expect(small.toString()).toContain("Finished");
  }
});

test("a chosen run's output takes the place of the finished ones", () => {
  const view = { run: "7be2f4", open: true };
  const lines = [
    "   Compiling serde v1.0.219",
    "\x1b[32m    Finished\x1b[0m in 26.41s\r",
    "error: no\tway",
    "10%\r55%\r100%",
  ];
  const { s } = draw(FLEETS.one, { view, output: lines });
  const y = rowOf(s, "Output of cargo build --release");
  expect(s.toString()).not.toMatch(/^ {4}Finished/m);
  expect(s.lines().slice(y + 1, y + 5).map((l) => l.trimEnd())).toEqual(["       Compiling serde v1.0.219", "        Finished in 26.41s", "    error: no  way", "    100%"]); // biome-ignore format: a line
  const many = draw(FLEETS.one, { view, output: Array.from({ length: 200 }, (_, i) => `line ${i}`) }).s.toString();
  expect(many).toContain("line 199");
  expect(many).not.toContain("line 100");
  // While it runs, there may be something in a moment.
  for (const output of [null, []])
    expect(draw(FLEETS.one, { view, output }).s.toString()).toMatch(/Output of cargo.*\n {4}nothing to show yet *\n/);
  // One that is over, too.
  const past = pastOf(FLEETS.one, NOW);
  const last = past.runs.filter((r) => r.endedAt !== null).toSorted((a, b) => b.endedAt! - a.endedAt!)[0]!;
  expect(draw(FLEETS.one, { past, view: { run: last.id, open: true }, output: ["x"] }).s.toString()).toContain(
    `Output of ${last.command}`,
  );
  const over = (output: string[] | null) =>
    draw(FLEETS.one, { past, view: { run: last.id, open: true }, output }).s.toString();
  expect(over(null)).toContain("the output wasn't stored");
  expect(over([])).toContain("It didn't print anything.");
});

test("with an output open, the keys do the same as without: the next run, or a shell in its folder", () => {
  const past = pastOf(FLEETS.one, NOW);
  const status = { kept: past.runs.map((r) => ({ id: r.id, command: r.command, for: MINUTE })) };
  const go = (open: boolean, name: string, run: string) => {
    const o = { ...firstView(NOW - 60_000), run, open };
    return press(o, { name }, draw(FLEETS.one, { past, status, view: o, output: ["x"] }).spots, NOW);
  };
  const { spots } = draw(FLEETS.one, { past, status });
  const all = spots.flatMap(({ is }) => ("run" in is ? [is.run] : []));
  expect(all.length).toBeGreaterThan(6);
  for (const [i, id] of all.entries()) {
    expect(go(true, "down", id).view.run).toBe(all[Math.min(all.length - 1, i + 1)]!);
    expect(go(true, "up", id).view.run).toBe(all[Math.max(0, i - 1)]!);
    for (const key of ["x", "s"]) expect(go(true, key, id).act).toEqual(go(false, key, id).act);
  }
  expect(go(true, "s", all.at(-1)!).act).toEqual({ shell: all.at(-1)! });
});

test("why the daemon doesn't answer is said when it has been silent for a while, not at once", () => {
  const lines = (heardAt: number) => {
    const s = testSheet(...WIDE);
    const n = nowView(statusOf(FLEETS.one, NOW), pastOf(FLEETS.one, NOW), heardAt, 47, "it doesn't start");
    drawNow(s, firstView(NOW - 60_000), n, null, NOW);
    return s.toString();
  };
  expect(lines(NOW - 60_000)).toMatch(/^ {4}! it doesn't start/m);
  expect(lines(NOW - 500)).not.toContain("it doesn't start");
});

test("without a load there are no graphs and no zeros", () => {
  const { s } = draw([{ ...FLEETS.one[0]!, old: true }]);
  expect(s.toString()).not.toMatch(/ 0(\.0)? (of|cores|GB)/);
  for (const line of s.lines()) expect(line.slice(55)).not.toMatch(/[▁▂▃▄▅▆▇█]/);
  expect(s.toString()).toContain("16 cores");
  expect(rowOf(s, "cargo build")).toBeGreaterThan(0);
});

test("what isn't known of a finished run is left out: how long it took, how it ended, and more if the machine said", () => {
  const { s } = draw(FLEETS.one);
  const first = rowOf(s, "Finished") + 1;
  expect(s.lines()[first]!.trimEnd()).toMatch(
    /^ {4}[✓✗] .* on \w{6} .* min ago .* (\d+\.\d cores|exit \d) +\d+\.\d GB +\d*m? ?\d+s$/,
  );
  const past = pastOf(FLEETS.one, NOW);
  for (const r of past.runs) if (r.endedAt) Object.assign(r, { cpuMs: null, ram: null, code: null });
  expect(draw(FLEETS.one, { past }).s.lines()[first]!.trimEnd()).toMatch(/^ {4}· .* min ago +stopped +\d*m? ?\d+s$/);
});

test("a status that is old isn't shown as now", () => {
  for (const [heardAgo, status, isOld] of [
    [4000, {}, false],
    [5500, {}, true],
    [20_000, { live: undefined }, false],
    [40_000, { live: undefined }, true],
  ] as const) {
    // biome-ignore format: a table
    const { s, spots } = draw(FLEETS.one, { heardAgo, status });
    expect([heardAgo, s.toString().includes("asking the daemon again")]).toEqual([heardAgo, isOld]);
    const hot = spots.filter((x) => "core" in x.is).map((x) => bright(s.at(x.x, x.y).bg));
    expect(Math.max(...hot) > bright(heat(0.33))).toBe(!isOld);
    const wire = s.at(18, rowOf(s, "47°")).fg;
    expect(wire === C.wire).toBe(isOld);
  }
});

test("before the daemon has said anything, the record says what is there", () => {
  const s = testSheet(...WIDE);
  drawNow(s, firstView(NOW), nowView(null, pastOf(FLEETS.three, NOW), 0, null), null, NOW);
  expect(s.toString()).toContain("kvqmna");
  expect(s.toString()).toContain("cargo build --release");
  expect(s.toString()).toContain("asking the daemon");
  expect(s.toString()).not.toMatch(/NaN|°/);
});

test("before the daemon has said anything, a machine whose start nobody noted is up, not starting", () => {
  const past = structuredClone(pastOf(FLEETS.one, NOW));
  Object.assign(past.machines.at(-1)!, { readyAt: null, from: null });
  expect(nowView(null, past, 0, null).machines.map((m) => m.state)).toEqual(["up"]);
  Object.assign(past.machines.at(-1)!, { from: "image" });
  expect(nowView(null, past, 0, null).machines.map((m) => m.state)).toEqual(["starting"]);
});

test("a machine that a person has deleted says so until it is gone, also if it no longer answers", () => {
  const status = statusOf(FLEETS.one, NOW);
  const account = status.accounts[0]! as { machines: { why: string; silentFor?: number }[] };
  Object.assign(account.machines[0]!, { why: "being deleted", silentFor: 30_000 });
  expect(draw(FLEETS.one, { status }).s.toString()).toContain("being deleted");
});

test("a machine that doesn't answer, one that is saved and one that goes say so", () => {
  const says = (o: Partial<Box>) => draw([{ ...FLEETS.one[0]!, runs: [], ...o }]).s.toString();
  expect(says({ silentFor: 7000 })).toContain("doesn't answer");
  expect(says({ state: "saving" })).toContain("being saved");
  expect(says({ state: "maybe" })).toContain("being deleted");
  expect(says({ building: true })).toContain("building a base");
  expect(says({ idleFor: 4 * MINUTE })).toContain("idle, deleted in 6 min 0 s");
  expect(says({ state: "starting", ago: 12 * SECOND })).toMatch(/starting, 12 s of about 4\d s/);
  expect(draw([{ ...FLEETS.three[2]!, silentFor: 7000 }]).s.toString()).toContain("can't be reached");
});

test("every run can be chosen, in the order it is seen, and every core pointed at", () => {
  for (const size of SIZES) {
    const { s, spots } = draw(FLEETS.three, { size });
    const runs = spots.filter((x) => "run" in x.is);
    expect(runs.map((x) => x.y)).toEqual(runs.map((x) => x.y).toSorted((a, b) => a - b));
    expect(new Set(runs.map((x) => JSON.stringify(x.is))).size).toBe(runs.length);
    for (const x of runs) expect(s.lines()[x.y]!.slice(x.x).trim()).not.toBe("");
  }
  const { s, spots } = draw(FLEETS.one, { view: { over: { x: 0, y: 0, machine: "heatpipe-kvqmna", core: 4 } } });
  expect(s.toString()).toMatch(/core 5 of kvqmna {2}9\d% {2}cargo build --release/);
  expect(spots.filter((x) => "core" in x.is).length).toBe(16);
  // What came of something is at the foot for a while, and the core under the mouse again after that.
  const after = (ago: number) => {
    const over = { x: 0, y: 0, machine: "heatpipe-kvqmna", core: 4 };
    return draw(FLEETS.one, { view: { over, said: { text: "It has already finished.", at: NOW - ago } } }).s.toString();
  };
  expect(after(1000)).not.toContain("core 5 of kvqmna");
  expect(after(10_000)).toContain("core 5 of kvqmna");
});

test("whatever there is to show, nothing lies over the keys, and an output that is open can be read", () => {
  for (const boxes of Object.values(FLEETS))
    for (const [
      cols,
      rows,
    ] of [[80, 24], [80, 25], [80, 27], [97, 24], [97, 29], [123, 24], [123, 33], [123, 38]] as const) // biome-ignore format: a line
      for (const n of [0, 2, 6]) {
        const status = statusOf(boxes, NOW);
        Object.assign(status.accounts[0]!, { needsYou: Array.from({ length: n }, (_, i) => `trouble ${i}`) });
        const show = (view: Partial<View>) =>
          draw(boxes, { size: [cols, rows], status, view, output: ["one", "two", "three"] }).s; // (it is strict: letters over letters throw)
        const shut = show({});
        expect(shut.lines()[rows - 2]!.trim()).toMatch(/^↑↓ choose a run .*q quit$/);
        const at = shut.find("Finished");
        if (at) expect(shut.lines()[at.y + 1]!.trim()).not.toBe("");
        const id = boxes[0]?.runs?.[0]?.id ?? pastOf(boxes, NOW).runs.at(-1)!.id;
        const open = show({ run: id, open: true });
        const title = rowOf(open, "Output of ");
        expect(open.lines().slice(title + 1, title + 4).map((l) => l.trim())).toEqual(["one", "two", "three"]); // biome-ignore format: a line
        expect(open.lines()[rows - 2]!.trim()).toMatch(/q quit$/);
      }
});

test("commands of any length and with anything in them take one line, with the columns after them in place", () => {
  const odd = ["bash -c \nexport A=1;\t\x1b[31mred\x1b[0m && echo 日本語 🚀", "x".repeat(5000), "日".repeat(3000)];
  const runs = odd.map((command, i) => ({ ...FLEETS.one[0]!.runs![0]!, id: `odd${i}`, command, project: "a-project-with-a-long-name" })); // biome-ignore format: a line
  for (const size of SIZES) {
    const { s } = draw([{ ...FLEETS.one[0]!, runs }], { size });
    const lines = s.lines().filter((l) => l.includes("●"));
    expect(lines.length).toBe(3);
    for (const l of lines) expect(Bun.stringWidth(l.slice(0, l.indexOf("6.6 cores")))).toBe(Bun.stringWidth(lines[0]!.slice(0, lines[0]!.indexOf("6.6 cores")))); // biome-ignore format: a line
  }
});

test("numbers and words beside each other have a space between them", () => {
  for (const size of SIZES)
    for (const boxes of [FLEETS.seven, FLEETS.three]) {
      const busy = boxes.map((b) => ({ ...b, building: !b.runs?.length }));
      expect(draw(busy, { size }).s.toString()).not.toMatch(/GB[a-z0-9]|cores\d|of \d+[a-z]/);
    }
});

test("more runs than there is room for: each machine is there, and says how many it doesn't show", () => {
  const runs = Array.from({ length: 30 }, (_, i) => ({
    ...FLEETS.one[0]!.runs![0]!,
    id: `many${i}`,
    command: `job ${i}`,
  }));
  for (const size of SIZES) {
    const { s } = draw([{ ...FLEETS.one[0]!, runs }, ...FLEETS.three.slice(1)], { size });
    for (const name of ["kvqmna", "xhdwtr", "attic"]) rowOf(s, name);
    const shown = s.lines().filter((l) => /job \d+ /.test(l)).length;
    expect(s.toString()).toContain(`and ${30 - shown} more`);
  }
  const boxes = Array.from({ length: 40 }, (_, i): Box => ({ ...FLEETS.one[0]!, name: `heatpipe-m${i}`, runs: [] }));
  expect(draw(boxes, { size: [80, 24] }).s.toString()).toMatch(/and \d+ more machines/);
});

test("the bar under the laptop is red when it is over 70 degrees, and as always otherwise", () => {
  for (const [degrees, color] of [
    [null, C.dim],
    [47, C.dim],
    [70, C.dim],
    [71, C.bad],
    [96, C.bad],
  ] as const)
    for (const boxes of [FLEETS.none, FLEETS.three]) {
      const s = testSheet(...WIDE);
      const n = nowView(statusOf(boxes, NOW), pastOf(boxes, NOW), NOW, degrees);
      drawNow(s, firstView(NOW - 60_000), n, null, NOW);
      const bar = s.find("▔".repeat(13))!;
      expect([bar.x, s.at(bar.x, bar.y).fg, s.at(bar.x + 12, bar.y).fg]).toEqual([4, color, color]);
    }
});

test("the laptop's own heat is the processor's, or none where nobody says", () => {
  const files: Record<string, string> = {
    "0/type": "acpitz\n",
    "0/temp": "62000\n",
    "1/type": "x86_pkg_temp\n",
    "1/temp": "71400\n",
  };
  const read = (f: string) => files[f.replace("/sys/class/thermal/thermal_zone", "")] ?? null;
  expect(degreesOf(["thermal_zone0", "thermal_zone1", "cooling_device0"], read)).toBe(71);
  expect(degreesOf(["thermal_zone0"], read)).toBeNull();
  expect(degreesOf([], read)).toBeNull();
});

test("only what can be done is offered: to stop a run that runs, to look into one that is held", () => {
  const past = pastOf(FLEETS.one, NOW);
  const held = past.runs.filter((r) => r.code === 1).at(-1)!;
  const status = { kept: [{ id: held.id, command: held.command, for: MINUTE }] };
  const at = (run: string | null) => draw(FLEETS.one, { past, status, view: { run } });
  const is = (run: string) =>
    at(run)
      .spots.map((x) => x.is)
      .find((x) => "run" in x && x.run === run);
  const keys = (run: string | null) => at(run).s.lines()[36]!;
  const over = past.runs.filter((r) => r.code === 0).at(-1)!;
  expect(is("7be2f4")).toEqual({ run: "7be2f4", stop: 'Stop "cargo build --release"?' });
  expect(is(held.id)).toEqual({ run: held.id, shell: true });
  expect(is(over.id)).toEqual({ run: over.id });
  expect(keys("7be2f4")).toMatch(/x stop it/);
  expect(keys(held.id)).toMatch(/s shell in its folder/);
  for (const other of [null, over.id]) expect(keys(other)).not.toMatch(/x stop|s shell/);
  expect(at(held.id).s.toString()).toContain("folder kept");
  // One that waits has nothing to stop from here.
  const waits = draw(FLEETS.three);
  expect(waits.spots.filter((x) => "run" in x.is && x.is.run.startsWith("waits") && "stop" in x.is)).toEqual([]);
});

/** A record in which some heavy commands stayed on the laptop. */
function withStayed(): Past {
  const past = structuredClone(pastOf(FLEETS.one, NOW));
  for (const r of past.runs) if (r.endedAt) Object.assign(r, { because: "ready", rule: "tests" });
  const last = past.runs.filter((r) => r.endedAt !== null).at(-1)!;
  past.runs.push({
    ...{ ...last, id: "stayed1", machine: "here", command: "pnpm test packages/web/cart", at: NOW - 100 * SECOND },
    ...{ endedAt: NOW - 96 * SECOND, cpuMs: null, ram: null, because: "short", reason: "it took 4 s last time" },
  });
  return past;
}

test("a heavy command that stayed is among the finished ones, on the laptop, with the reason", () => {
  for (const size of [WIDE, [180, 50]] as const) {
    const { s } = draw(FLEETS.one, { past: withStayed(), size });
    const line = s.lines()[rowOf(s, "Finished") + 1]!;
    expect(line.trimEnd()).toMatch(/^ {4}✓ pnpm test packages\/web\/cart .* on laptop .*it took 4 s last time +4s$/);
  }
  const { s } = draw(FLEETS.one, { past: withStayed(), size: [80, 24] });
  expect(s.toString()).toContain("on laptop");
  // It is the laptop's own work, so it wasn't spared that.
  const spared = (past: Past) => /month +(\S+ \(\S+\))/.exec(draw(FLEETS.one, { past }).s.toString())![1];
  const much = withStayed();
  much.runs.at(-1)!.at -= 5 * 60 * MINUTE;
  expect(spared(much)).toBe(spared(withStayed()));
});

/** What is said under the laptop when these ran on a machine: when each ended, and its CPU time. */
function sparedBy(runs: [endedAt: number, cpuMs: number][], boxes = FLEETS.three): string[] {
  const past = structuredClone(pastOf(boxes, NOW));
  const one = past.runs.find((r) => r.endedAt !== null)!;
  past.runs = runs.map(([endedAt, cpuMs], i) => ({ ...one, id: `spared${i}`, at: endedAt - SECOND, endedAt, cpuMs }));
  const { s } = draw(boxes, { past, size: [180, 50] });
  const at = s.find("Load spared");
  return at ? s.lines().slice(at.y, at.y + 3).map((l) => l.slice(5, 23).trimEnd()) : []; // biome-ignore format: a line
}

test("under the laptop is the CPU time it was spared, and how long all its cores would have needed", () => {
  const [now, before] = [NOW - MINUTE, dayStarts(NOW, 1)[0]! - MINUTE];
  const HOUR = 60 * MINUTE;
  expect(sparedBy([[now, 5.9 * HOUR], [before, 2.9 * HOUR]])).toEqual(["Load spared", "today 5.9h (44m)", "month 8.8h (1.1h)"]); // biome-ignore format: a line
  expect(sparedBy([[now, 40 * MINUTE], [before, 119.4 * HOUR]])).toEqual(["Load spared", "today  40m (5m)", "month 120h (15h)"]); // biome-ignore format: a line
  expect(sparedBy([[now, 4 * MINUTE]])).toEqual(["Load spared", "today 4m (<1m)", "month 4m (<1m)"]);
  // The widest there is still ends before the wire.
  expect(sparedBy([[now, 900 * HOUR], [before, 900 * HOUR]])).toEqual(["Load spared", "today  900h (113h)", "month 1800h (225h)"]); // biome-ignore format: a line
  // Nothing today: only the month is there. Nothing at all: neither.
  expect(sparedBy([[before, 2 * HOUR]]).slice(0, 2)).toEqual(["Load spared", "month 2.0h (15m)"]);
  expect(sparedBy([[before, 2 * HOUR]])[2]).not.toContain("today");
  expect(sparedBy([])).toEqual([]);
  // The time is read first, and the brackets are dim.
  const { s } = draw(FLEETS.none);
  const [value, bracket] = [s.find("21h")!, s.find("(2.6h)")!];
  expect([s.at(value.x, value.y).fg, s.at(bracket.x, bracket.y).fg]).toEqual([C.ink, C.dim]);
});

test("that heatpipe is off is said at the top, and the wire from the laptop is cut", () => {
  const off = { ...pastOf(FLEETS.one, NOW), routing: [{ at: NOW - DAY, isOn: true }, { at: NOW - MINUTE, isOn: false }] }; // biome-ignore format: a line
  const { s } = draw(FLEETS.one, { past: off });
  const at = s.find("heatpipe is off")!;
  expect([at.y, s.at(at.x, at.y).fg, s.at(at.x, at.y).bold]).toEqual([3, C.bad, true]);
  expect(s.lines()[3]).toContain("commands run on the laptop");
  const wire = s.lines()[rowOf(s, "47°")]!.slice(16, 28);
  expect(wire).toMatch(/^━╸ +╺━+/);
  const on = { ...off, routing: [{ at: NOW - DAY, isOn: false }, { at: NOW - MINUTE, isOn: true }] }; // biome-ignore format: a line
  expect(draw(FLEETS.one, { past: on }).s.toString()).not.toContain("heatpipe is off");
  for (const size of SIZES) expect(draw(FLEETS.one, { past: off, size }).s.toString()).toContain("heatpipe is off");
});

test("what a shell was given is shown, not the shell, and what was typed above its output", () => {
  const command = "bash -c export XDG_CACHE_HOME=/tmp/x; time node scripts/test.mjs core/capacity.test.ts";
  const run = { ...FLEETS.one[0]!.runs![0]!, command, gb: 0.003 };
  const { s } = draw([{ ...FLEETS.one[0]!, runs: [run] }], { view: { run: run.id, open: true }, output: ["x"] });
  expect(s.toString()).toContain("● node scripts/test.mjs");
  expect(s.toString()).toContain("Output of bash -c export XDG_CACHE_HOME=/tmp/x; time node");
  // Little memory is said in MB: 0.0 GB would say nothing.
  expect(s.toString()).toContain(" 3 MB ");
  expect(s.toString()).not.toContain("0.0 GB");
});

const WEB = { root: "/w/shop", folder: "apps/web", branch: "main" };
/** Three of the same command, as somebody checks all packages at once. */
const same = (...where: Partial<typeof WEB>[]): Box => ({
  ...FLEETS.full[0]!,
  runs: [{ ...FLEETS.full[0]!.runs![0]!, command: "tsc --noEmit", ...WEB, ...where[0] }],
  queue: where.slice(1).map((w) => ({ ...FLEETS.full[0]!.queue![0]!, command: "tsc --noEmit", ...WEB, ...w })),
});

test("the folder has a column after the project, so all commands begin at the same place", () => {
  for (const size of SIZES) {
    const { s } = draw([same({}, { folder: "apps/cli" }, { folder: "" })], { size });
    const line = (text: string) => s.lines()[rowOf(s, text)]!;
    for (const text of ["apps/web", "apps/cli"]) expect(line(text)).toMatch(/[●◌] tsc --n\S+ .*apps\//);
    const waits = s.lines().filter((l) => l.includes("◌ tsc"));
    expect(waits.length).toBe(2);
    expect(waits[0]!).toMatch(/shop {7}apps\/cli /);
    expect(waits[1]!).not.toContain("apps/");
    expect(waits.map((l) => l.indexOf("shop"))).toEqual([waits[0]!.indexOf("shop"), waits[0]!.indexOf("shop")]);
    const at = s.find("apps/cli")!;
    expect(s.at(at.x, at.y).fg).toBe(C.dim);
  }
  // In a wide window the columns are above one another: what runs, what waits and what is over.
  const past = pastOf(FLEETS.one, NOW);
  const last = past.runs.filter((r) => r.endedAt !== null).toSorted((a, b) => b.endedAt! - a.endedAt!)[0]!;
  Object.assign(last, WEB);
  const { s } = draw([same({}, {})], { past, size: [180, 50] });
  const its = s.lines().filter((l) => l.includes("apps/web"));
  expect(its.length).toBe(3);
  for (const l of its) expect(l.indexOf("apps/web")).toBe(its[0]!.indexOf("apps/web"));
  expect(its[2]).toMatch(/[✓✗] .* apps\/web +on \S+ +.* ago/);
});

test("without folders nothing has another place than before", () => {
  const lines = (box: Box) => draw([box], { size: [180, 50] }).s.toString();
  expect(lines(same({ folder: "" }, { folder: "" }))).toBe(lines(same({ folder: undefined }, { folder: undefined })));
});

test("a long folder keeps its end, which tells it from the others, and leaves room for the command", () => {
  const folder = "packages/platform/src/videos/streaming/adapters";
  for (const size of SIZES) {
    const { s } = draw([same({ folder }, { folder })], { size });
    const its = s.lines().filter((l) => /[●◌] tsc .*adapte/.test(l));
    expect(its.length).toBe(2);
    for (const l of its) expect(l).toMatch(/ …\/?([a-z]+\/)*adapte(rs|…) /);
  }
  const { s } = draw([same({ folder: "a\x1b[31m\nb" }, { folder: "日本語".repeat(40) })], { size: [180, 50] });
  expect(s.toString()).toMatch(/● tsc .* a b /);
});

test("the branch is said while there are several checkouts of a project, and there is room", () => {
  const other = { root: "/w/other", branch: "sam/12-less-clutter" };
  const wide = { size: [190, 38] as const, past: EMPTY };
  const two = draw([same({}, {}, other)], wide).s.toString();
  expect(two).toMatch(/◌ tsc --noEmit {2}on main .* apps\/web /);
  expect(two).toMatch(/◌ tsc --noEmit {2}on sam\/12-less-clutter .* apps\/web /);
  expect(draw([same({}, {}, { folder: "" })], wide).s.toString()).not.toContain("on main");
  // Without a branch it is told by its folder's name.
  expect(draw([same({}, { root: "/w/shop-2", branch: undefined })], wide).s.toString()).toContain("on shop-2 ");
  // The command goes first.
  expect(draw([same({}, {}, other)], { size: [80, 24], past: EMPTY }).s.toString()).not.toContain("on main");
});

test("opened, a command says where it runs in full, and one that waits how it stands in the queue", () => {
  const HOME = process.env.HOME!;
  const box = same({ root: `${HOME}/trees/shop-12` }, { folder: "apps/cli" }, {});
  const { spots } = draw([box]);
  const ids = spots.flatMap(({ is }) => ("run" in is ? [is.run] : []));
  const open = (run: string, size: readonly [number, number] = WIDE) =>
    draw([box], { size, view: { run, open: true }, output: ["one"] }).s;
  const runs = open(ids[0]!);
  const y = rowOf(runs, "Output of tsc --noEmit");
  expect(runs.lines().slice(y + 1, y + 5).map((l) => l.trim())).toEqual(["folder  ~/trees/shop-12/apps/web", "branch  main", "", "one"]); // biome-ignore format: a line
  const waits = open(ids[1]!).toString();
  expect(waits).toMatch(/folder {2}\/w\/shop\/apps\/cli *\n/);
  expect(waits).toMatch(/waits {3}1st in line, for CPUs, needs 13\.0 GB, starts in about 30 s *\n/);
  expect(waits).not.toContain("Output of");
  expect(waits).toContain("↵ back");
  expect(draw([box], { view: { run: ids[1]! } }).s.toString()).toContain("↵ details");
  // One that stayed on the laptop: why, in full.
  const past = pastOf([box], NOW);
  const last = past.runs.filter((r) => r.endedAt !== null).toSorted((a, b) => b.endedAt! - a.endedAt!)[0]!;
  Object.assign(last, {
    machine: "here",
    because: "short",
    reason: "no machine was ready, and it took 20 s last time",
  });
  const here = draw([box], { past, view: { run: last.id, open: true }, output: ["one"] }).s.toString();
  expect(here).toMatch(/why {5}on the laptop: no machine was ready, and it took 20 s last time *\n/);
  // In a small window it takes one line, so that the output has the rest.
  const small = open(ids[0]!, [80, 24]);
  const at = rowOf(small, "Output of tsc");
  expect(small.lines()[at + 1]!.trim()).toBe("~/trees/shop-12/apps/web  on main");
  expect(small.lines()[at + 2]!.trim()).toBe("one");
});

test("the same command waiting in two folders is two: the choice stays with its own when the first one starts", () => {
  const id = (box: Box, n: number) => draw([box]).spots.flatMap(({ is }) => ("run" in is ? [is.run] : []))[n];
  const both = same({}, { folder: "apps/cli" }, { folder: "apps/io" });
  expect(id(same({}, { folder: "apps/io" }), 1)).toBe(id(both, 2)!);
});
