import { expect, test } from "bun:test";
import type { Past, PastMachine } from "../src/laptop/db.ts";
import type { Status } from "../src/laptop/messages.ts";
import { C, heat } from "../src/status/colors.ts";
import { drawMachines } from "../src/status/machines.ts";
import { firstView, press, type Spot, type View } from "../src/status/view.ts";
import { machinesView } from "../src/status/views.ts";
import { type Box, DAY, FLEETS, HOUR, MINUTE, pastOf, SECOND, statusOf } from "./fleet.ts";
import { SIZES, type TestSheet, testSheet } from "./sheet.ts";

/** A Tuesday afternoon. */
const NOW = new Date("2027-01-12T16:20:00").getTime();
const WIDE = [123, 38] as const;
const EMPTY: Past = { machines: [], runs: [], minutes: [], routing: [] };
type Options = { size?: readonly [number, number]; view?: Partial<View>; status?: Partial<Status>; past?: Past };
/** A record that takes a while to make up is made up once. */
const pasts = new Map<Box[], Past>();
function recordOf(boxes: Box[]): Past {
  const past = pasts.get(boxes) ?? pastOf(boxes, NOW);
  pasts.set(boxes, past);
  return past;
}
function draw(boxes: Box[], o: Options = {}): { s: TestSheet; spots: Spot[] } {
  const s = testSheet(...(o.size ?? WIDE));
  const m = machinesView(statusOf(boxes, NOW, o.status), o.past ?? recordOf(boxes), NOW);
  const spots = drawMachines(s, { ...firstView(NOW - MINUTE), screen: "machines", ...o.view }, m, NOW);
  return { s, spots };
}
const rowOf = (s: TestSheet, text: string | RegExp) => {
  const at = s.find(text);
  if (!at) throw new Error(`${text} isn't there:\n${s}`);
  return at.y;
};
const gone = (o: Partial<PastMachine>): PastMachine => ({
  ...{ name: "heatpipe-ghosts", account: "work", size: "c-16", price: 0.5, madeAt: NOW - 3 * HOUR },
  ...{ readyAt: NOW - 3 * HOUR + 44 * SECOND, goneAt: NOW - 2 * HOUR, why: "idle", from: "image", cpus: 16 },
  memory: 32 * 2 ** 30,
  ...o,
});

for (const size of SIZES)
  for (const [name, boxes] of Object.entries(FLEETS))
    test(`${name} at ${size.join(" by ")}`, () => {
      const { s } = draw(boxes, { size });
      expect(s.toString()).toMatchSnapshot();
      expect(s.toString()).not.toMatch(/NaN|undefined|null|Infinity/);
    });

test("what is up comes first, then what is gone, by day, with the day's name once", () => {
  const { s } = draw(FLEETS.three);
  const [up, over] = [rowOf(s, "Up"), rowOf(s, "Gone")];
  for (const name of ["heatpipe-kvqmna", "heatpipe-xhdwtr", "attic"]) {
    expect(rowOf(s, name)).toBeGreaterThan(up);
    expect(rowOf(s, name)).toBeLessThan(over);
  }
  const days = s.lines().slice(over + 1).map((l) => /^ {2}(?: |›) (Today|[A-Z][a-z]{2} [ \d]\d)/.exec(l)?.[1]).filter(Boolean); // biome-ignore format: a line
  expect(days.length).toBeGreaterThan(1);
  expect(new Set(days).size).toBe(days.length);
});

test("days take turns with two grounds, and what is up has none", () => {
  const { s } = draw(FLEETS.one, { view: { machine: "heatpipe-kvqmna" } });
  const over = rowOf(s, "Gone");
  const grounds: string[] = [];
  let day = "";
  for (let y = over + 1; s.lines()[y]!.trim(); y++) {
    const name = s.lines()[y]!.slice(4, 10).trim();
    const bg = s.at(20, y).bg;
    expect([C.groundA, C.groundB]).toContain(bg);
    if (name && name !== day) grounds.push(bg);
    else expect(bg).toBe(grounds.at(-1)!);
    day = name || day;
  }
  for (const [i, g] of grounds.slice(1).entries()) expect(g).not.toBe(grounds[i]!);
  expect(s.at(20, rowOf(s, "Up") + 1).bg).toBe(C.chosen);
  expect(draw(FLEETS.three, { view: { machine: "heatpipe-xhdwtr" } }).s.at(20, rowOf(s, "Up") + 1).bg).toBe(C.page);
});

test("a machine's life: blue until it was ready, then as busy as it was, then a thin line", () => {
  const m = gone({ madeAt: NOW - 30 * MINUTE, readyAt: NOW - 25 * MINUTE, goneAt: NOW - 5 * MINUTE });
  const minutes = Array.from({ length: 10 }, (_, i) => ({ machine: m.name, at: m.readyAt! + i * MINUTE, cores: 16, most: 16, ram: 5e9 })); // biome-ignore format: a line
  const { s } = draw([], { past: { ...EMPTY, machines: [m], minutes } });
  const y = rowOf(s, "ghosts");
  const line = s.lines()[y]!.slice(43);
  const [, blue, busy, idle] = /^(▄+)(█+)(▁+) /.exec(line)!;
  expect(blue!.length / (blue!.length + busy!.length + idle!.length)).toBeCloseTo(0.2, 1);
  expect(busy!.length).toBeCloseTo(idle!.length, -0.5);
  expect([s.at(43, y).fg, s.at(43 + blue!.length + busy!.length + 1, y).fg]).toEqual([C.cold, C.idle]);
  // From before minutes were kept: its runs, all at one height.
  const runs = [{ ...pastOf([], NOW).runs[0]!, machine: m.name, at: m.readyAt!, endedAt: m.readyAt! + 10 * MINUTE }];
  const before = draw([], { past: { ...EMPTY, machines: [{ ...m, readyAt: null, from: null }], runs } }).s;
  expect(before.lines()[y]!.slice(43)).toMatch(/^▁+▅+▁+ /);
  expect(before.lines()[y]).toContain(" – ");
});

test("the details: what became of it, the most memory it used, and what ran on it, the newest first", () => {
  const says = (why: string) => draw([], { past: { ...EMPTY, machines: [gone({ why })] } }).s.toString();
  expect(says("idle")).toContain("heatpipe-ghosts went when idle");
  expect(says("asked to")).toContain("was deleted by hand");
  expect(says("the laptop left")).toContain("went when the laptop left");
  expect(says("the cloud doesn't know it any more")).toContain("isn't known to the cloud any more");
  expect(says("off")).toContain("was found switched off");
  expect(says("silent")).toContain("had stopped answering");
  expect(says("no capacity in blr1")).toContain("no capacity in blr1");

  const { s, spots } = draw(FLEETS.one);
  const names = spots.flatMap((x) => ("machine" in x.is ? [x.is.machine] : []));
  const past = pastOf(FLEETS.one, NOW);
  const busiest = names.find((n) => past.runs.filter((r) => r.machine === n).length > 14)!;
  const chosen = draw(FLEETS.one, { view: { machine: busiest } }).s;
  const its = past.runs.filter((r) => r.machine === busiest);
  const title = chosen.lines().findIndex((l) => l.startsWith(`  › ${busiest}`));
  expect(title).toBeGreaterThan(rowOf(chosen, "Gone"));
  expect(chosen.lines()[title]).toMatch(/\d+ of 32 GB at most/);
  const time = (at: number) => new Date(at).toTimeString().slice(0, 5);
  expect(chosen.lines()[title + 1]).toStartWith(`    ${time(its.at(-1)!.at)}`);
  const shown = chosen
    .lines()
    .slice(title + 1)
    .filter((l) => /^ {4}\d\d:\d\d/.test(l)).length;
  expect(chosen.toString()).toContain(`and ${its.length - shown} more`);
  // Nothing lies behind the details, and both the row and they have a mark in front.
  for (let x = 4; x < 60; x++) expect(chosen.at(x, title + 1).bg).toBe(C.page);
  expect(chosen.lines().filter((l) => l.startsWith("  › ")).length).toBe(2);
  expect(s.toString()).toContain("heatpipe-kvqmna is up");
  expect(draw(FLEETS.three, { view: { machine: "heatpipe-xhdwtr" } }).s.toString()).toContain(
    "heatpipe-xhdwtr is starting",
  );
  expect(draw(FLEETS.three, { view: { machine: "heatpipe-xhdwtr" } }).s.toString()).toContain(
    "Nothing has run on it yet.",
  );
});

test("the heaps of cold starts are named where they are", () => {
  for (const size of [WIDE, [180, 50]] as const) {
    const { s } = draw(FLEETS.one, { size });
    expect(s.toString()).toMatch(/\d+ cold starts in 30 days/);
    const image = s.find(/\d+ s from the saved image/)!;
    const plain = s.find(/\d min( \d+ s)? from plain Ubuntu/)!;
    expect(image.x).toBeLessThan(plain.x);
    // Right beneath each name there is its heap.
    const beneath = (at: { x: number; y: number }, w: number) => s.lines()[at.y + 1]!.slice(at.x, at.x + w);
    expect(beneath(image, 12)).toMatch(/[▁▂▃▄▅▆▇█]/);
    expect(beneath(plain, 28)).toMatch(/[▁▂▃▄▅▆▇█]/);
  }
  const few = pastOf([], NOW, 7);
  few.machines = few.machines.slice(0, 3);
  const { s } = draw([], { past: few });
  expect(s.toString()).toMatch(/3 cold starts in 30 days/);
  expect(s.toString()).not.toContain("from the saved image");
  expect(s.toString()).toMatch(/typically \d+ s/);
});

test("the second line has the saved image and the watcher", () => {
  const { s } = draw(FLEETS.one);
  const y = rowOf(s, "saved image: 10.3 GB, 2 days old");
  expect(y).toBe(rowOf(s, "machines in 7 days") + 1);
  expect(s.lines()[y]).toContain("no watcher");
  const account = statusOf(FLEETS.one, NOW).accounts[0] as Extract<Status["accounts"][number], { spent: number }>;
  const watched = (ok: boolean) => draw(FLEETS.one, { status: { accounts: [{ ...account, watcher: { url: "", ok, message: "403", askedAt: 0 } }] } }).s; // biome-ignore format: a line
  expect(watched(true).toString()).toContain("watcher: on");
  const broken = watched(false).find("the watcher doesn't work")!;
  expect(watched(false).at(broken.x, broken.y).fg).toBe(C.bad);
  const two = draw(FLEETS.one, { status: { accounts: [account, { ...account, account: "play", machines: [], image: null }] } }).s; // biome-ignore format: a line
  expect(two.toString()).toContain("work: saved image");
});

test("a long list goes along with the choice, down to the first machine there ever was and back", () => {
  for (const size of SIZES) {
    let view: View = { ...firstView(NOW - MINUTE), screen: "machines" };
    const seen = new Set<string>();
    const all = draw(FLEETS.three, { size }).spots.filter((x) => "machine" in x.is).length;
    for (let i = 0; i < all + 3; i++) {
      const { s, spots } = draw(FLEETS.three, { size, view });
      const name = view.machine ?? "heatpipe-kvqmna";
      const spot = spots.find((x) => "machine" in x.is && x.is.machine === name)!;
      expect(spot.h).toBe(1);
      expect(s.lines()[spot.y]!.slice(0, 40)).toContain(name.replace(/^heatpipe-|^host:mine:/, ""));
      expect(s.at(2, spot.y).char).toBe("›");
      seen.add(name);
      ({ view } = press(view, { name: "down" }, spots, NOW));
    }
    expect(seen.size).toBe(all);
    for (let i = 0; i < all; i++)
      ({ view } = press(view, { name: "up" }, draw(FLEETS.three, { size, view }).spots, NOW));
    expect(view.machine).toBe("heatpipe-kvqmna");
  }
});

test("nothing yet: it says how there will be something", () => {
  for (const size of SIZES)
    expect(draw([], { size, past: EMPTY, status: { accounts: [] } }).s.toString()).toContain(
      "No machine yet. The first heavy command makes one.",
    );
});

test("a machine that is up since yesterday, one that never came up, and one that cost nothing", () => {
  const past: Past = {
    ...EMPTY,
    machines: [
      gone({ name: "heatpipe-sincey", madeAt: NOW - DAY, readyAt: NOW - DAY + 40 * SECOND, goneAt: null, why: null }),
      gone({ name: "heatpipe-neverr", readyAt: null }),
      gone({ name: "heatpipe-shortt", madeAt: NOW - DAY, goneAt: NOW - DAY, readyAt: null, from: null }),
    ],
  };
  const { s } = draw([], { past });
  expect(s.lines()[rowOf(s, "sincey")]).toMatch(/● Mon {3}16:20 .* 24h 0m +0 +\$12\.00/);
  expect(s.lines()[rowOf(s, "neverr")]).toMatch(/ – +1h 0m +0 +\$0\.50/);
  expect(s.lines()[rowOf(s, "shortt")]).toMatch(/ – +0s +0 +\$0\.01/);
  expect(heat(0.5)).toStartWith("#");
});

test("a machine that is starting is blue from end to end", () => {
  const { s } = draw(FLEETS.three);
  const y = rowOf(s, "xhdwtr");
  expect(s.lines()[y]!.slice(43).trimEnd()).toMatch(/^▄+ +starting/);
});

test("a machine of heatpipe's that is up can be deleted, with what that ends in the question, and no other", () => {
  const { spots } = draw(FLEETS.three);
  const down = (name: string) => {
    const is = spots.map((x) => x.is).find((x) => "machine" in x && x.machine.endsWith(name));
    return is && "down" in is ? is.down : undefined;
  };
  expect(down("kvqmna")).toBe('Delete heatpipe-kvqmna? "pnpm test packages/web" and 2 more are running on it.');
  expect(down("xhdwtr")).toBe("Delete heatpipe-xhdwtr?");
  expect(down("attic")).toBeUndefined();
  const gone = spots.filter(
    (x) => "machine" in x.is && !FLEETS.three.some((b) => (x.is as { machine: string }).machine.endsWith(b.name)),
  );
  expect(gone.length).toBeGreaterThan(9);
  for (const x of gone) expect("down" in x.is).toBe(false);
  const keys = (machine: string) => draw(FLEETS.three, { view: { machine } }).s.lines()[36]!;
  expect(keys("heatpipe-kvqmna")).toContain("d delete it");
  expect(keys("host:mine:attic")).not.toContain("d delete");
  const one = { ...FLEETS.one[0]!, runs: FLEETS.one[0]!.runs!.slice(0, 1) };
  const its = draw([one], { past: pastOf([one], NOW) }).spots[0]!.is;
  expect("down" in its && its.down).toBe('Delete heatpipe-kvqmna? "cargo build --release" is running on it.');
});
