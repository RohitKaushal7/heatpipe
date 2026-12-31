import { expect, test } from "bun:test";
import type { Past, PastMachine } from "../src/laptop/db.ts";
import type { Status } from "../src/laptop/messages.ts";
import { C, heat } from "../src/status/colors.ts";
import { drawMachines } from "../src/status/machines.ts";
import { firstView, press, type Spot, type View } from "../src/status/view.ts";
import { machinesView } from "../src/status/views.ts";
import { type Box, DAY, FLEETS, HOUR, inTwo, MINUTE, pastOf, SECOND, statusOf } from "./fleet.ts";
import { SIZES, type TestSheet, testSheet } from "./sheet.ts";

/** A Tuesday afternoon. */
const NOW = new Date("2027-01-12T16:20:00").getTime();
const WIDE = [123, 38] as const;
const EMPTY: Past = { machines: [], runs: [], minutes: [], routing: [], images: [] };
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

test("with several accounts each machine says whose it is, in the list and below it", () => {
  const xhd = "heatpipe-xhdwtr";
  const past = recordOf(FLEETS.three);
  const two = { ...past, machines: past.machines.map((m) => (m.name === xhd ? { ...m, account: "rohitkaushal7", size: "e5-16-32" } : m)) }; // biome-ignore format: a line
  for (const size of [...SIZES, [100, 30], [139, 38], [140, 38]] as const) {
    const status = inTwo(statusOf(FLEETS.three, NOW), [xhd]);
    const { s } = draw(FLEETS.three, { size, status, past: two, view: { machine: xhd } });
    const row = (name: string) => s.lines()[rowOf(s, new RegExp(`● .*${name}`))]!;
    const its = row("xhdwtr");
    if (size[0] >= 100) expect(its).toMatch(/xhdwtr +rohitkaushal7 +e5-16-32 /);
    else expect(its).toMatch(/xhdwtr +rohit\w*… +\S/);
    if (size[1] >= 29) expect(row("kvqmna")).toMatch(/kvqmna +work +c-16 /);
    expect(s.toString()).toContain("heatpipe-xhdwtr (rohitkaushal7) is starting");
    // The person's own is told by its name.
    expect(row("attic")).toMatch(/attic +yours/);
    expect(draw(FLEETS.three, { size, status, past: two, view: { machine: "host:mine:attic" } }).s.toString()).toContain("attic is your own"); // biome-ignore format: a line
  }
  // What became of it isn't cut off for that: the name is said in fewer letters, then the account.
  const away = { ...gone({ account: "rohitkaushal7" }), name: "heatpipe-bwovvw" };
  const minutes = [{ machine: away.name, at: away.readyAt!, cores: 1, most: 1, ram: 3 * 2 ** 30 }];
  const over = draw([], { past: { ...EMPTY, machines: [away, gone({})], minutes }, view: { machine: away.name } }).s;
  expect(over.toString()).toMatch(/› bwovvw \(rohitkau…\) deleted when idle +3 of 32 GB at most/);
  // With one there is nothing to tell apart.
  expect(draw(FLEETS.one).s.toString()).not.toMatch(/ work |\(work\)/);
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

/** The names of the columns. */
const HEADS = /ready in +up for/;
test("the lives have a time axis, from nought to the longest one there is, in steps there is room for", () => {
  const upFor = (minutes: number, i: number) => {
    const madeAt = NOW - (i + 1) * DAY;
    return gone({
      name: `heatpipe-upfor${i}`,
      madeAt,
      readyAt: madeAt + 30 * SECOND,
      goneAt: madeAt + minutes * MINUTE,
    });
  };
  for (const [width, all, axis] of [
    [200, [58, 5, 25, 1], "0 min 5 10 15 20 25 30 35 40 45 50 55"],
    [123, [58, 10, 20, 1], "0 min 10 20 30 40 50"],
    [97, [58, 15, 30, 1], "0 min 15 30 45"],
    [123, [4, 1, 2], "0 min 1 2 3"],
    [123, [24, 5, 10], "0 min 5 10 15 20"],
    [123, [110, 30, 60], "0 min 30 60 90"],
    [123, [9 * 60, 120, 240], "0 h 2 4 6 8"],
    [123, [40 * 60, 6 * 60, 12 * 60], "0 h 6 12 18 24 30 36"],
  ] as const) {
    const { s } = draw([], { size: [width, 38], past: { ...EMPTY, machines: all.map(upFor).toReversed() } });
    const top = s.lines()[rowOf(s, HEADS)]!;
    expect(top).toMatch(/ {3}ready in/);
    const [from, to] = [top.indexOf("0"), top.indexOf("ready in")];
    expect(top.slice(from, to).trim().replace(/ +/g, " ")).toBe(axis);
    // A machine that was up for as long as a number says ends right there, where a thin line goes down through the rows.
    const isHours = axis.startsWith("0 h");
    for (const [i, minutes] of all.entries()) {
      const label = isHours ? minutes / 60 : minutes;
      if (i === 0 || !axis.split(" ").includes(`${label}`)) continue;
      const x = from + top.slice(from, to).search(new RegExp(`(?<= )${label}(?!\\d)`));
      const line = s.lines()[rowOf(s, new RegExp(`(heatpipe-)?upfor${i} `))]!;
      expect(line[x]).toBe("▏");
      expect(line[x - 1]).not.toBe(" ");
    }
  }
});

test("the axis goes by what can be seen, and what the colours mean stands above it", () => {
  const one = (i: number, minutes: number) => {
    const madeAt = NOW - (80 - i) * HOUR;
    return gone({
      name: `heatpipe-number${i}`,
      madeAt,
      readyAt: madeAt + 44 * SECOND,
      goneAt: madeAt + minutes * MINUTE,
    });
  };
  const machines = Array.from({ length: 60 }, (_, i) => one(i, i === 0 ? 600 : 12));
  const at = (name: string) => draw([], { past: { ...EMPTY, machines }, view: { machine: name } }).s;
  expect(at("heatpipe-number59").toString()).toMatch(/0 min +2 +4 +6 +8 +10 /);
  expect(at("heatpipe-number0").toString()).toMatch(/0 h +2 +4 +6 +8 /);
  const s = at("heatpipe-number59");
  expect(rowOf(s, "▄ starting  ▄ running  ▁ idle")).toBe(rowOf(s, HEADS) - 1);
});

test("the details: what became of it, the most memory it used, and what ran on it, the newest first", () => {
  const says = (why: string) => draw([], { past: { ...EMPTY, machines: [gone({ why })] } }).s.toString();
  expect(says("idle")).toContain("heatpipe-ghosts deleted when idle");
  expect(says("asked to")).toContain("deleted by hand");
  expect(says("the laptop left")).toContain("deleted, laptop was away");
  expect(says("the cloud doesn't know it any more")).toContain("no longer in the cloud");
  expect(says("off")).toContain("found switched off");
  expect(says("silent")).toContain("stopped answering");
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
  const without = draw(FLEETS.one, { status: { accounts: [{ ...account, watcher: null, stopsItself: true }] } }).s;
  expect(without.toString()).toContain("no watcher needed");
  const broken = watched(false).find("the watcher doesn't work")!;
  expect(watched(false).at(broken.x, broken.y).fg).toBe(C.bad);
});

test("each account has a line, with what all of its saved images cost a month", () => {
  const account = statusOf(FLEETS.one, NOW).accounts[0] as Extract<Status["accounts"][number], { spent: number }>;
  const accounts = [account, { ...account, account: "play", machines: [], stopsItself: true as const }, { ...account, account: "new", machines: [], image: null }]; // biome-ignore format: a line
  const kept = (its: string, days: number, bytes: number) => ({ account: its, madeAt: NOW - days * DAY, goneAt: null, bytes }); // biome-ignore format: a line
  const images = [kept("work", 3, 9.7e9), kept("play", 4, 50e9), kept("work", 2, 10.3e9)];
  const past = { ...recordOf(FLEETS.one), images: [{ ...kept("work", 9, 90e9), goneAt: NOW - DAY }, ...images] };
  const lines = draw(FLEETS.one, { status: { accounts }, past, size: [180, 50] })
    .s.lines()
    .slice(3, 9);
  expect(lines[1]).toMatch(/^ {4}work +2 saved images: 20\.0 GB, newest 2 days old +\$0\.06 per GB a month \(about \$1\.20 a month\) +no watcher *$/); // biome-ignore format: a line
  expect(lines[2]).toMatch(/^ {4}play +saved image: 50\.0 GB, 4 days old +\$0\.06 per GB a month \(about \$3\.00 a month\) +no watcher needed *$/); // biome-ignore format: a line
  expect(lines[3]).toMatch(/^ {4}new +no saved image yet +no watcher *$/);
  expect(lines[5]).toMatch(/^ {4}Up/);
  // In a smaller window the price goes, but not what it comes to.
  for (const size of SIZES) {
    const text = draw(FLEETS.one, { status: { accounts: accounts.slice(0, 2) }, past, size }).s.toString();
    expect(text).toMatch(/^ {4}work .*about \$1\.20 a month.* no watcher$/m);
    expect(text).toMatch(/^ {4}play .*about \$3\.00 a month.* no watcher needed$/m);
  }
  const small = draw(FLEETS.one, { status: { accounts }, past, size: SIZES[0] }).s.toString();
  expect(small).toContain("and 2 more accounts, see Config");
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
      "No machine yet. The first heavy command starts one.",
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
  expect(s.lines()[y]!.slice(43).trimEnd()).toMatch(/^▄+[ ▏]+starting/);
});

test("a machine whose start nobody noted isn't said to be starting, however long it is up", () => {
  const old = gone({
    name: "heatpipe-older",
    madeAt: NOW - 5 * HOUR,
    readyAt: null,
    goneAt: null,
    why: null,
    from: null,
  });
  const past = { ...EMPTY, machines: [old] };
  for (const size of SIZES) {
    const { s } = draw([], { size, past });
    const row = s.lines()[rowOf(s, /older +/)]!;
    expect(row).toContain(" – ");
    expect(row).toContain("5h 0m");
    expect(s.toString()).toContain("heatpipe-older is up");
    expect(s.toString()).not.toMatch(/older.*starting/);
  }
  const { s } = draw([], { past: { ...EMPTY, machines: [{ ...old, from: "image" }] } });
  expect(s.toString()).toContain("heatpipe-older is starting");
});

test("one that is being deleted says so, and isn't offered to be deleted again", () => {
  for (const [state, why, words] of [
    ["up", "being deleted", "heatpipe-kvqmna is being deleted"],
    ["maybe", "being deleted", "heatpipe-kvqmna is being deleted"],
    ["maybe", "may exist, cloud didn't confirm", "heatpipe-kvqmna may exist, cloud didn't confirm"],
  ]) {
    const status = statusOf(FLEETS.one, NOW);
    Object.assign((status.accounts[0]! as { machines: object[] }).machines[0]!, { state, why });
    const { s, spots } = draw(FLEETS.one, { status, view: { machine: "heatpipe-kvqmna" } });
    expect(s.toString()).toContain(words!);
    expect(s.toString()).not.toContain("d delete it");
    expect(spots.find((x) => "machine" in x.is && x.is.machine === "heatpipe-kvqmna")!.is).toEqual({
      machine: "heatpipe-kvqmna",
    });
  }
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

test("what ran on a machine has its folder after the project, as on Now", () => {
  const past = structuredClone(recordOf(FLEETS.one));
  const last = past.runs.filter((r) => r.endedAt !== null).at(-1)!;
  Object.assign(last, { root: "/w/shop", folder: "apps/web" });
  for (const size of SIZES) {
    const { s } = draw(FLEETS.one, { past, size: [size[0], 38], view: { machine: last.machine } });
    expect(s.toString()).toMatch(/[✓✗] \S.* apps\/web +\d/);
  }
});
