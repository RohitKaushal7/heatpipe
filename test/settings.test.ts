import { expect, test } from "bun:test";
import type { Past } from "../src/laptop/db.ts";
import type { AccountStatus } from "../src/laptop/keeper.ts";
import type { Status } from "../src/laptop/messages.ts";
import { C } from "../src/status/colors.ts";
import { drawSettings } from "../src/status/settings.ts";
import { firstView, type Spot } from "../src/status/view.ts";
import { settingsView } from "../src/status/views.ts";
import { type Box, DAY, FLEETS, MINUTE, pastOf, statusOf } from "./fleet.ts";
import { SIZES, type TestSheet, testSheet } from "./sheet.ts";

/** A Tuesday afternoon. */
const NOW = new Date("2027-01-12T16:20:00").getTime();
const EMPTY: Past = { machines: [], runs: [], minutes: [], routing: [], images: [] };
const PAST = pastOf([], NOW);
const accountOf = (s: Status) => s.accounts[0]! as AccountStatus & { watcher: null };

type Options = {
  size?: readonly [number, number];
  past?: Past;
  status?: Partial<Status>;
  /** Fields of the account that are something else. */
  account?: Partial<AccountStatus>;
  mistake?: string;
  waitingCosts?: number;
  config?: string | null;
};
const CONFIG = "~/.config/heatpipe/config.toml";
function draw(boxes: Box[], o: Options = {}): { s: TestSheet; spots: Spot[] } {
  const s = testSheet(...(o.size ?? ([123, 38] as const)));
  const status = statusOf(boxes, NOW, o.status);
  if (status.accounts[0]) Object.assign(status.accounts[0], o.account);
  const past = o.past ?? (boxes.length === 0 ? PAST : pastOf(boxes, NOW));
  const m = settingsView(status, past, o.waitingCosts ?? 0.2, NOW);
  const v = { ...firstView(NOW - MINUTE), screen: "settings" as const };
  return {
    s,
    spots: drawSettings(s, v, m, {
      now: NOW,
      mistake: o.mistake ?? null,
      config: o.config === undefined ? CONFIG : o.config,
    }),
  };
}
const rowOf = (s: TestSheet, text: string | RegExp) => {
  const at = s.find(text);
  if (!at) throw new Error(`${text} isn't there:\n${s}`);
  return at.y;
};

for (const size of SIZES)
  for (const name of ["one", "none"] as const)
    test(`${name} at ${size.join(" by ")}`, () => {
      const { s } = draw(FLEETS[name], { size });
      expect(s.toString()).toMatchSnapshot();
      expect(s.toString()).not.toMatch(/NaN|undefined|null|Infinity|\$0\b/);
    });

test("a suggestion says how sure it is, what changes on both sides, and what to write", () => {
  for (const size of SIZES) {
    const text = draw([], { size }).s.toString();
    expect(text).toMatch(/Idle time +10 min +→ +20 min +sure/);
    expect(text).toContain("$7 a month more for machines, 52 min less waiting");
    expect(text).toContain("idle_minutes = 20 under [accounts.work] in config.toml");
    expect(text).toMatch(/Machine size +c-16 +→ +c-8 +sure/);
    expect(text).toContain("$13 a month less for machines, up to 52 min more waiting");
    expect(text).toContain('size = "c-8" under [accounts.work] in config.toml');
    expect(text).toContain("The next start is from plain Ubuntu (3 minutes)");
    expect(text).not.toContain("…");
  }
});

test("a bar is as long as what it comes to, on one scale, with the one that is set marked", () => {
  const { s } = draw([]);
  const long = (label: string) => [...s.lines()[rowOf(s, new RegExp(` ${label} +█`))]!].filter((c) => c === "█").length;
  expect(long("10 min") / long("5 min")).toBeCloseTo(47.1 / 53.5, 1);
  expect(long("c-8") / long("10 min")).toBeCloseTo(24.2 / 47.1, 1);
  expect(s.toString()).toMatch(/› 10 min +█/);
  expect(s.toString()).toMatch(/› c-16 +█/);
  // The one that would suit better stands out from the others.
  const isBold = (label: string) => {
    const y = rowOf(s, new RegExp(` ${label} +█`));
    return s.at(s.lines()[y]!.indexOf(label), y).bold;
  };
  expect(["5 min", "10 min", "20 min", "c-8", "c-16"].map(isBold)).toEqual([false, false, true, true, false]);
  expect(s.toString()).toContain("not enough memory in 81 minutes");
});

test("too early, nothing yet, and nothing to compare with are said in words", () => {
  const today = new Date(NOW).setHours(0, 0, 0, 0);
  const since = (days: number): Past => ({
    ...PAST,
    machines: PAST.machines.filter((m) => m.madeAt >= today - days * DAY),
    runs: PAST.runs.filter((r) => r.at >= today - days * DAY),
    minutes: PAST.minutes.filter((m) => m.at >= today - days * DAY),
  });
  const early = draw([], { past: since(2) }).s.toString();
  expect(early).toMatch(/Idle time +10 min +learning, [123] of 7 days/);
  expect(early).not.toMatch(/→|in config\.toml/);
  const empty = draw([], { past: EMPTY }).s.toString();
  expect(empty).toContain("Learning from your days");
  expect(empty).toMatch(/Idle time +10 min +learning, 0 of 7 days/);
  expect(empty).toMatch(/Machine size +c-16 +nothing to compare it with yet/);
  expect(empty).not.toMatch(/NaN|undefined|null|Infinity/);
  // A daemon from before says neither the size nor which others there are.
  const old = draw([], { account: { size: undefined, sizes: undefined, maxRunHours: undefined } }).s.toString();
  expect(old).toContain("nothing to compare it with yet");
  expect(old).toMatch(/→ +20 min/);
  expect(old).not.toMatch(/NaN|undefined|null|Longest run/);
});

test("without an account on a cloud, or one that can't be asked, it says that", () => {
  expect(draw([], { status: { accounts: [] } }).s.toString()).toContain("there is none yet");
  const broken = draw([], { status: { accounts: [{ account: "work", error: "there is no token" }] } }).s;
  expect(broken.toString()).toContain("work: there is no token");
  expect(broken.toString()).not.toContain("there is none yet");
  // Another one doesn't take its place without a word.
  for (const size of SIZES) {
    const play = { ...accountOf(statusOf([], NOW)), account: "play" };
    const status = { accounts: [{ account: "work", error: "there is no token" }, play] };
    const { s } = draw([], { size, status });
    const at = s.find("work: there is no token")!;
    expect(s.at(at.x, at.y).fg).toBe(C.bad);
    expect(s.toString()).toContain("play, a minute of waiting counts as 20 cents");
  }
  // The daemon hasn't answered yet: nothing is known, and nothing is claimed.
  const s = testSheet(123, 38);
  const m = settingsView(null, PAST, 0.2, NOW);
  drawSettings(s, firstView(NOW), m, { now: NOW, mistake: null, config: CONFIG });
  expect(s.toString()).not.toMatch(/there is none yet|Idle time/);
});

test("a mistake in waiting_costs is said, in red, where its value would be", () => {
  const text = "waiting_costs should be dollars, from 0 to 10";
  const { s } = draw([], { mistake: text });
  const at = s.find(text)!;
  expect(s.at(at.x, at.y).fg).toBe(C.bad);
  expect(s.toString()).not.toContain("counts as");
  for (const past of [PAST, EMPTY])
    expect(draw([], { past, mistake: text, size: [80, 24] }).s.toString()).toContain(text);
});

test("what waiting counts as, in words", () => {
  for (const [costs, words] of [
    [0.2, "20 cents"],
    [0.01, "1 cent"],
    [0.015, "1.5 cents"],
    [1.5, "$1.50"],
    [0, "nothing"],
  ] as const)
    expect(draw([], { waitingCosts: costs }).s.toString()).toContain(`a minute of waiting counts as ${words}`);
});

test("of several accounts it is the one that is used, by name", () => {
  const other = { ...accountOf(statusOf([], NOW)), account: "play" };
  const { s } = draw([], { status: { accounts: [other, accountOf(statusOf([], NOW))] } });
  expect(s.toString()).toContain("work, a minute of waiting counts as 20 cents");
  expect(draw([]).s.toString()).not.toContain("work,");
});

test("a limit that will be reached and a run that nearly was too long are in red", () => {
  const { s } = draw([], { account: { limit: 25, maxRunHours: 0.05 } });
  for (const text of [/at this pace you will reach it on \d+ Jan/, "the longest took 2 min 26 s"]) {
    const at = s.find(text)!;
    expect(s.at(at.x, at.y).fg).toBe(C.bad);
  }
  expect(draw([], { account: { limit: 20 } }).s.toString()).toContain("the limit is reached");
});

test("why heavy commands stayed is said when a setting could change it, whatever is in the reason", () => {
  const stayed = Array.from({ length: 6 }, (_, i) => ({
    ...PAST.runs[0]!,
    ...{ id: `s${i}`, machine: "here", at: NOW - i * MINUTE, endedAt: NOW, because: "variable" },
    reason: `DATABASE_URL is set,\x1b[2J but it ${"and so on ".repeat(30)}`,
  }));
  for (const size of SIZES) {
    const { s } = draw([], { size, past: { ...PAST, runs: [...PAST.runs, ...stayed] } });
    expect(s.toString()).toMatch(/Ran locally +6 runs of shop: DATABASE_URL is set, but it .*…/);
  }
  expect(draw([]).s.toString()).toMatch(/Ran locally +nothing happened often enough to suggest a change/);
});

test("a machine whose cores are all busy a lot is said to be, though no bigger one is suggested", () => {
  const past = { ...PAST, minutes: PAST.minutes.map((m, i) => ({ ...m, most: i % 3 === 0 ? 16 : 8 })) };
  const text = draw([], { past }).s.toString();
  expect(text).toMatch(/all 16 cores were busy in 3\d% of its busy minutes/);
  expect(draw([], { past, size: [80, 24] }).s.toString()).not.toMatch(/all 16 cores.*…/);
  expect(text).not.toContain("c-32");
});

test("what isn't known isn't called a fit", () => {
  const only = [{ slug: "c-4", cpus: 4, memory: 8 * 2 ** 30, price: 0.125 }];
  const small = {
    ...PAST,
    machines: PAST.machines.map((m) => ({ ...m, size: "c-4", cpus: 4 })),
    minutes: PAST.minutes.map((m) => ({ ...m, most: 4, ram: 2 ** 30 })),
  };
  const alone = draw([], { past: small, account: { size: "c-4", sizes: only } }).s.toString();
  expect(alone).toMatch(/Machine size +c-4 +there is no smaller size to compare it with/);
  expect(alone).not.toMatch(/c-4 .*fits you/);
  const s = testSheet(80, 24);
  const m = settingsView(statusOf([], NOW), PAST, 0.2, NOW);
  const unsure = { ...m, idle: { ...m.idle!, advice: { is: "unsure" as const, value: 5 } } };
  drawSettings(s, firstView(NOW), unsure, { now: NOW, mistake: null, config: CONFIG });
  expect(s.toString()).toMatch(/Idle time +10 min +not sure yet/);
  expect(s.toString()).toContain("5 min would cost less, but not on enough days");
  expect(s.toString()).not.toMatch(/Idle time.*fits/);
});

test("the first run that is still going, a limit with cents, and a long account name", () => {
  const first = {
    ...PAST.machines.at(-1)!,
    madeAt: NOW - 5 * MINUTE,
    readyAt: NOW - 4 * MINUTE,
    goneAt: null,
    why: null,
  };
  const going = { ...PAST.runs[0]!, machine: first.name, at: NOW - 4 * MINUTE, endedAt: null, code: null };
  const text = draw([], {
    past: { ...EMPTY, machines: [first], runs: [going] },
    account: { limit: 12.5 },
  }).s.toString();
  expect(text).not.toContain("nothing has run yet");
  expect(text).toMatch(/Longest run +6 h +no runs yet/);
  expect(text).toMatch(/Monthly limit +\$12\.50 /);
  for (const size of SIZES) {
    const account = "production-north";
    const past = { ...PAST, machines: PAST.machines.map((m) => ({ ...m, account })) };
    const { s } = draw([], { size, past, account: { account } });
    expect(s.toString()).toContain("idle_minutes = 20 under [accounts.production-north]");
  }
});

test("what the colours mean stands beneath the bars there are", () => {
  const today = new Date(NOW).setHours(0, 0, 0, 0);
  // (six days with a pause to go by, and more with minutes)
  const past = { ...PAST, runs: PAST.runs.filter((r) => r.at >= today - 6 * DAY) };
  const m = settingsView(statusOf([], NOW), past, 0.2, NOW);
  const s = testSheet(123, 38);
  drawSettings(
    s,
    firstView(NOW),
    { ...m, idle: { ...m.idle!, advice: { is: "learning", days: 6 } } },
    { now: NOW, mistake: null, config: CONFIG },
  );
  const lines = s.lines();
  const legend = lines.findIndex((l) => /█ machines +█ waiting/.test(l));
  expect(lines[legend - 1]).toMatch(/c-16 +█/);
});

test("the config file is there as a link, whatever else there is to say or no room for", () => {
  const stayed = Array.from({ length: 12 }, (_, i) => ({
    ...PAST.runs[0]!,
    ...{
      id: `s${i}`,
      machine: "here",
      at: NOW - i * MINUTE,
      endedAt: NOW,
      because: "variable",
      reason: `reason ${i % 2}`,
    },
  }));
  const trouble = [accountOf(statusOf([], NOW)), { account: "play", error: "there is no token" }];
  for (const size of SIZES)
    for (const o of [
      {},
      { past: EMPTY },
      { status: { accounts: [] } },
      { mistake: "waiting_costs should be dollars, from 0 to 10" },
      { past: { ...PAST, runs: [...PAST.runs, ...stayed] }, status: { accounts: trouble } },
    ] as Options[]) {
      const { s, spots } = draw([], { size, ...o });
      const at = s.find(CONFIG)!;
      expect(s.lines()[at.y]).toMatch(/^ {4}Config file +~/);
      expect([s.at(at.x, at.y).link, s.at(at.x + CONFIG.length - 1, at.y).link, s.at(at.x - 1, at.y).link]).toEqual([true, true, false]); // biome-ignore format: a line
      const spot = spots.find((x) => "open" in x.is)!;
      expect([spot.x, spot.y, spot.w, spot.is]).toEqual([at.x, at.y, CONFIG.length, { open: true }]);
      expect(s.lines()[size[1] - 2]).toContain("e open config.toml");
    }
  // One that is far away is cut at its beginning: its name is what one looks for.
  const far = draw([], { size: [80, 24], config: `/home/some/${"a-long-folder/".repeat(9)}config.toml` }).s;
  expect(far.toString()).toMatch(/Config file +….*a-long-folder\/config\.toml$/m);
  const none = draw([], { config: null });
  expect(none.s.toString()).not.toMatch(/Config file|open config/);
  expect(none.spots).toEqual([]);
});
