import { expect, test } from "bun:test";
import { C } from "../src/status/colors.ts";
import { drawFoot, drawFrame, drawKeys } from "../src/status/frame.ts";
import { firstView, type Key, press, type Spot, type View } from "../src/status/view.ts";
import { SIZES, testSheet } from "./sheet.ts";

const NOW = 1_800_000_000_000;
const key = (name: string): Key => ({ name });
/** What a view becomes after these keys. */
function after(keys: string[], v: Partial<View> = {}, spots: Spot[] = []): View {
  return keys.reduce((view, k) => press(view, key(k), spots, NOW).view, { ...firstView(NOW - 5000), ...v });
}
const row = (y: number, is: Spot["is"], more: Partial<Spot> = {}): Spot => ({ x: 4, y, w: 50, h: 1, is, ...more });
const RUNS = [row(6, { run: "a" }), row(7, { run: "b" }), row(12, { run: "c" })];
const MACHINES = ["one", "two", "three"].map((machine, i) => row(6 + i, { machine }));

test("the numbers open the screens, and Tab goes round", () => {
  expect(["1", "2", "3", "4"].map((k) => after([k]).screen)).toEqual(["now", "machines", "history", "config"]);
  expect([1, 2, 3, 4].map((n) => after(Array(n).fill("tab")).screen)).toEqual(["machines", "history", "config", "now"]);
  expect(after(["2"]).openedAt).toBe(NOW);
  expect(after(["1"]).openedAt).toBe(NOW - 5000); // (it was open)
  expect(press(firstView(NOW), key("q"), [], NOW).act).toEqual({ quit: true });
});

test("up and down go from one to the next, and stop at the ends", () => {
  expect(
    [["down"], ["down", "down"], ["down", "down", "down", "down"], ["up"]].map((k) => after(k, {}, RUNS).run),
  ).toEqual(["a", "b", "c", "c"]);
  expect(after(["down", "down", "k", "k"], {}, RUNS).run).toBe("a");
  // What was chosen isn't there any more: from the top again.
  expect(after(["down"], { run: "gone" }, RUNS).run).toBe("a");
  expect(after(["down"], {}, []).run).toBeNull();
  // On Machines the first one is chosen without anybody's doing.
  expect(after(["down"], { screen: "machines" }, MACHINES).machine).toBe("two");
  expect(after(["up"], { screen: "machines", machine: "three" }, MACHINES).machine).toBe("two");
  const commands = ["x", "y"].map((command, i) => row(20 + i, { command }));
  expect(after(["down", "down"], { screen: "history" }, commands).command).toBe("y");
});

test("enter shows the output of what is chosen, esc closes that first and lets go of the choice next", () => {
  expect(after(["return"], {}, RUNS).open).toBe(false);
  const open = after(["down", "return"], {}, RUNS);
  expect([open.run, open.open]).toEqual(["a", true]);
  expect(after(["return"], open, RUNS).open).toBe(false);
  const closed = after(["escape"], open, RUNS);
  expect([closed.run, closed.open]).toEqual(["a", false]);
  expect(after(["escape"], closed, RUNS).run).toBeNull();
  expect(after(["escape"], { screen: "history", day: 5, command: "x" })).toMatchObject({ day: null, command: null });
});

test("on History, left and right choose a day, and r goes from 7 to 30 days and lets go of it", () => {
  const days = [100, 200, 300].map((day, i) => row(5, { day }, { x: 30 + i * 9, w: 9, h: 20 }));
  const at = (keys: string[], v: Partial<View> = {}) => after(keys, { screen: "history", ...v }, days).day;
  expect([
    at(["left"]),
    at(["right"]),
    at(["left", "left"]),
    at(["left"], { day: 100 }),
    at(["right"], { day: 200 }),
  ]).toEqual([300, 300, 200, 100, 300]);
  const month = after(["r"], { screen: "history", day: 200 }, days);
  expect([month.range, month.day, month.openedAt]).toEqual([30, null, NOW]);
  expect(after(["r"], month).range).toBe(7);
  // Elsewhere these do nothing.
  expect(after(["left", "r"], {}, RUNS)).toEqual(after([], {}, RUNS));
});

test("the mouse does the same: a click chooses, another one on the same lets go", () => {
  const click = (v: Partial<View>, x: number, y: number, spots: Spot[]) =>
    press({ ...firstView(NOW), ...v }, { click: { x, y } }, spots, NOW).view;
  expect(click({}, 10, 7, RUNS).run).toBe("b");
  expect(click({ run: "b", open: true }, 10, 7, RUNS)).toMatchObject({ run: null, open: false });
  expect(click({ run: "b" }, 10, 9, RUNS).run).toBe("b"); // (on nothing)
  expect(click({}, 16, 1, [row(1, { tab: "history" }, { x: 14, w: 7 })]).screen).toBe("history");
  expect(click({ screen: "machines" }, 5, 8, MACHINES).machine).toBe("three");
  expect(click({ screen: "machines", machine: "three" }, 5, 8, MACHINES).machine).toBe("three");
  // The one drawn last is on top.
  const both = [row(5, { day: 1 }, { h: 10 }), row(8, { command: "x" })];
  expect(click({ screen: "history" }, 5, 8, both)).toMatchObject({ command: "x", day: null });
  const over = press(firstView(NOW), { over: { x: 5, y: 6 } }, [row(6, { core: ["one", 3] })], NOW).view;
  expect(over.over).toEqual({ x: 5, y: 6, machine: "one", core: 3 });
  expect(press(over, { over: { x: 5, y: 9 } }, [], NOW).view.over).toBeNull();
});

const month = (o = {}) => ({ spent: 20.807, limit: 50, account: "work", ...o });
const frameOf = (
  list: Parameters<typeof drawFrame>[2],
  v: Partial<View> = {},
  [w, h]: readonly [number, number] = [80, 24],
) => {
  const s = testSheet(w, h);
  return { s, spots: drawFrame(s, { ...firstView(NOW), ...v }, list) };
};

test("the frame names the screens, the open one in bold, and what the month has cost", () => {
  for (const size of SIZES) {
    const { s, spots } = frameOf([month()], { screen: "machines" }, size);
    expect(s.lines()[1]).toMatch(/^ {4}Now {3}Machines {3}History {3}Config {3,}\$20\.81 of \$50 this month {4}$/);
    const at = s.find("Machines")!;
    expect([s.at(at.x, at.y).bold, s.at(4, 1).bold]).toEqual([true, false]);
    expect(spots.map((x) => x.is)).toEqual([
      { tab: "now" },
      { tab: "machines" },
      { tab: "history" },
      { tab: "config" },
    ]);
    expect(press(firstView(NOW), { click: { x: at.x + 7, y: 1 } }, spots, NOW).view.screen).toBe("machines");
  }
});

test("each account's month is shown where there is room, with a line beneath for how much of its limit that is", () => {
  const list = [month(), month({ account: "rohitkaushal7", spent: 0.031 })];
  const { s } = frameOf(list, {}, [123, 38]);
  expect(s.lines()[1]).toMatch(/ {3}this month {3}work \$20\.81 of \$50 {3}rohitkaushal7 \$0\.03 of \$50 {4}$/);
  const [one, two] = [s.find("work $")!, s.find("rohitkaushal7 $")!];
  expect(s.lines()[2]!.slice(one.x)).toBe(`${"▔".repeat(18)}   ${"▔".repeat(26)}    `);
  const spent = (x: number, w: number) => Array.from({ length: w }, (_, i) => s.at(x + i, 2).fg).filter((c) => c !== C.hairline).length; // biome-ignore format: a line
  expect([spent(one.x, 18), spent(two.x, 26)]).toEqual([7, 0]);
  // That the daemon doesn't answer is said as well, or else the one nearest its limit is enough.
  for (const [w, all] of [
    [140, true],
    [123, false],
  ] as const) {
    // biome-ignore format: a line
    const t = testSheet(w, 38);
    drawFrame(t, firstView(NOW), list, "asking the daemon again");
    expect(t.lines()[1]).toContain("asking the daemon again");
    expect(t.lines()[1]!.includes("rohitkaushal7")).toBe(all);
  }
});

test("of several accounts the one nearest its limit is shown where there is no room for all, with its name", () => {
  const list = [
    month(),
    month({ account: "play", spent: 9, limit: 10 }),
    month({ account: "home", spent: 0, limit: 0 }),
  ];
  expect(frameOf(list).s.toString()).toContain("$9.00 of $10 this month (play)");
  expect(frameOf([]).s.toString()).not.toMatch(/\$|NaN/);
  expect(frameOf([month({ limit: 0, spent: 0 })]).s.toString()).toContain("$0.00 of $0 this month");
});

test("the money never lies over the screens' names, however long an account is called or how much was spent", () => {
  for (const name of ["work", "production", "a-very-long-name-for-an-account-of-the-cloud"])
    for (const size of SIZES)
      for (const silence of [null, "asking the daemon again"]) {
        const s = testSheet(size[0], size[1]); // (it is strict: letters over letters throw)
        const list = [
          month({ account: name, spent: 120.81, limit: 200 }),
          month({ account: "play", spent: 1, limit: 90 }),
        ];
        drawFrame(s, firstView(NOW), list, silence);
        expect(s.lines()[1]).toMatch(/^ {4}Now {3}Machines {3}History {3}Config {3}.*\$120\.81 of \$200/);
        if (silence) expect(s.lines()[1]).toMatch(/asking the daemon again|no answer/);
      }
});

test("the keys that do something are on the last line, and those that don't fit are left out", () => {
  const s = testSheet(40, 10);
  drawKeys(s, [["↑↓", "choose"], ["↵", "output"], ["x", "stop"], ["q", "quit"]]); // biome-ignore format: a line of keys
  expect(s.lines()[8]).toBe("    ↑↓ choose   ↵ output   q quit       ");
});

const STOP = 'Stop "pnpm test core"?';
const ASKED: Spot[] = [row(6, { run: "a", stop: STOP }), row(7, { run: "b" }), row(8, { run: "c", shell: true })];

test("x asks first, y alone does it, and any other key lets go", () => {
  const v = after(["down", "x"], {}, ASKED);
  expect(v.asking).toEqual({ what: "stop", id: "a", text: STOP, force: false });
  const yes = press(v, key("y"), ASKED, NOW);
  expect([yes.act, yes.view.asking]).toEqual([{ stop: "a" }, null]);
  for (const other of ["n", "x", "return", "q", "escape", "2", "down"]) {
    const no = press(v, key(other), ASKED, NOW);
    expect([other, no.act, no.view]).toEqual([other, null, { ...v, asking: null }]);
  }
  expect(press(v, { click: { x: 5, y: 7 } }, ASKED, NOW).view).toEqual({ ...v, asking: null });
  // A y that nobody asked for does nothing.
  expect(press(after(["down"], {}, ASKED), key("y"), ASKED, NOW).act).toBeNull();
});

test("x does nothing for a run that is over, or for none, and s only for one that is held", () => {
  expect(after(["x"], {}, ASKED).asking).toBeNull();
  expect(after(["down", "down", "x"], {}, ASKED).asking).toBeNull();
  const act = (keys: string[]) => press(after(keys, {}, ASKED), key("s"), ASKED, NOW).act;
  expect([act([]), act(["down"]), act(["down", "down", "down"])]).toEqual([null, null, { shell: "c" }]);
});

test("d asks about the chosen machine, on Machines alone, and never about one that can't be deleted", () => {
  const spots: Spot[] = [row(6, { machine: "one", down: "Delete one?" }), row(7, { machine: "host:mine:attic" })];
  const v = after(["d"], { screen: "machines" }, spots);
  expect(v.asking).toEqual({ what: "down", id: "one", text: "Delete one?", force: false });
  expect(press(v, key("y"), spots, NOW).act).toEqual({ down: "one", force: false });
  expect(after(["down", "d"], { screen: "machines" }, spots).asking).toBeNull();
  expect(after(["down", "d"], {}, ASKED).asking).toBeNull();
  // The machine turned out to be in use: asked once more, and then it is meant.
  const again = { ...v, asking: { ...v.asking!, force: true } };
  expect(press(again, key("y"), spots, NOW).act).toEqual({ down: "one", force: true });
});

test("what the keys leave in a view is only what a view has", () => {
  const has = Object.keys(firstView(NOW)).toSorted();
  const v = press(firstView(NOW), { click: { x: 5, y: 6 } }, ASKED, NOW).view;
  expect([v.run, Object.keys(v).toSorted()]).toEqual(["a", has]);
});

test("a question takes the place of the keys, and so does an answer, for a while", () => {
  const foot = (v: Partial<View>, now = NOW) => {
    const s = testSheet(80, 24);
    drawFoot(s, { ...firstView(NOW), ...v }, [["q", "quit"]], now);
    return s.lines()[22]!.trimEnd();
  };
  expect(foot({})).toBe("    q quit");
  const asking = { what: "stop" as const, id: "a", text: STOP, force: false };
  expect(foot({ asking })).toBe('    Stop "pnpm test core"?  y stops it   any other key cancels');
  expect(foot({ asking: { ...asking, what: "down", text: "Delete one?" } })).toContain("y deletes it");
  const said = { text: "heatpipe-abcdef is being deleted", at: NOW };
  expect([foot({ said }, NOW + 3000), foot({ said }, NOW + 9000)]).toEqual([
    "    heatpipe-abcdef is being deleted",
    "    q quit",
  ]);
  expect(foot({ said: { ...said, text: "x".repeat(200) } })).toHaveLength(76);
  // What takes longer stays until it is done, and leaves room for the keys.
  const goesOn = { ...said, goesOn: true as const };
  expect(foot({ said: goesOn }, NOW + 50_000)).toBe("    heatpipe-abcdef is being deleted   q quit");
  expect(foot({ said: { ...goesOn, text: "x".repeat(200) } })).toHaveLength(76);
});

test("e, or a click on it, opens the file that is shown, on Config alone", () => {
  const link: Spot[] = [{ x: 19, y: 12, w: 30, h: 1, is: { open: "/there/shop.toml" } }];
  const on = (screen: View["screen"]) => ({ ...firstView(NOW), screen });
  const opens = { open: "/there/shop.toml" };
  expect(press(on("config"), key("e"), link, NOW).act).toEqual(opens);
  expect(press(on("config"), { click: { x: 25, y: 12 } }, link, NOW).act).toEqual(opens);
  expect(press(on("config"), { click: { x: 5, y: 12 } }, link, NOW).act).toBeNull();
  expect(press(on("config"), key("e"), [], NOW).act).toBeNull(); // (there is none)
  for (const screen of ["now", "machines", "history"] as const)
    expect(press(on(screen), key("e"), link, NOW).act).toBeNull();
});

test("on Config the arrows go through the list from the one that is shown, and a click chooses", () => {
  const list = (isOn: string): Spot[] =>
    ["account:work", "project:shop", "laptop"].map((setup, i) => ({ x: 2, y: 4 + i, w: 20, h: 1, is: { setup, isOn: setup === isOn } })); // biome-ignore format: a line
  const v = { ...firstView(NOW), screen: "config" as const };
  const to = (from: string, name: string) => press(v, key(name), list(from), NOW).view.setup;
  expect([to("account:work", "down"), to("project:shop", "j"), to("laptop", "down")]).toEqual(["project:shop", "laptop", "laptop"]); // biome-ignore format: a line
  expect([to("account:work", "up"), to("laptop", "k")]).toEqual(["account:work", "project:shop"]);
  expect(press(v, { click: { x: 5, y: 6 } }, list("account:work"), NOW).view.setup).toBe("laptop");
  // One that is gone by now: from where the page is instead.
  expect(press({ ...v, setup: "project:gone" }, key("down"), list("account:work"), NOW).view.setup).toBe("project:shop"); // biome-ignore format: a line
  expect(press(v, key("down"), [], NOW).view.setup).toBeNull();
});
