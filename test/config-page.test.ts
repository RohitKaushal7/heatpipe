import { expect, test } from "bun:test";
import type { HandAccount } from "../src/laptop/config.ts";
import type { Past, RunRow } from "../src/laptop/db.ts";
import type { AccountStatus } from "../src/laptop/keeper.ts";
import type { Status } from "../src/laptop/messages.ts";
import { C } from "../src/status/colors.ts";
import { drawConfig, some, wrap } from "../src/status/config.ts";
import type { Setup } from "../src/status/setup.ts";
import { firstView, press, type Spot, type View } from "../src/status/view.ts";
import { configView, type Suiting, suitsOf, usedOf } from "../src/status/views.ts";
import { DAY, FLEETS, HOUR, listed, MINUTE, PLAIN, pastOf, SHOP, setupOf, statusOf, WORK } from "./fleet.ts";
import { SIZES, type TestSheet, testSheet } from "./sheet.ts";

/** A Tuesday afternoon. */
const NOW = new Date("2027-01-12T16:20:00").getTime();
const EMPTY: Past = { machines: [], runs: [], minutes: [], routing: [], images: [] };
const PAST = pastOf([], NOW);
const [ACCOUNT, PROJECT, LAPTOP] = ["account:work", `project:${listed("shop").file}`, "laptop"];
const accountOf = (s: Status) => s.accounts[0]! as AccountStatus & { watcher: null };
const base = accountOf(statusOf([], NOW));

type Options = {
  on?: string;
  size?: readonly [number, number];
  past?: Past;
  status?: Partial<Status> | null;
  /** Fields of the account that are something else. */
  account?: Partial<Status["accounts"][number]>;
  setup?: Partial<Setup>;
  mistake?: string;
  waitingCosts?: number;
  suiting?(s: Suiting): Suiting;
};
function draw(o: Options = {}): { s: TestSheet; text: string; spots: Spot[]; v: View } {
  const s = testSheet(...(o.size ?? ([123, 50] as const)));
  const status = o.status === null ? null : statusOf([], NOW, o.status);
  if (status?.accounts[0]) Object.assign(status.accounts[0], o.account);
  const [past, waitingCosts] = [o.past ?? PAST, o.waitingCosts ?? 0.2];
  const suiting = suitsOf(status, past, waitingCosts, NOW);
  const m = configView(status, setupOf(NOW, o.setup), o.suiting?.(suiting) ?? suiting, usedOf(past, NOW));
  const v = { ...firstView(NOW - MINUTE), screen: "config" as const, setup: o.on ?? null };
  const spots = drawConfig(s, v, m, { now: NOW, waitingCosts, mistake: o.mistake ?? null });
  return { s, spots, v, text: s.toString() };
}
/** The colour of what is written there. */
const colorOf = (s: TestSheet, text: string | RegExp) => {
  const at = s.find(text);
  if (!at) throw new Error(`${text} isn't there:\n${s}`);
  return s.at(at.x, at.y).fg;
};
/** The list on the left, and what is right of it. */
const halves = (s: TestSheet) => {
  const at = s.lines()[3]!.indexOf("› ", 5);
  return [s.lines().map((l) => l.slice(0, at)).join("\n"), s.lines().map((l) => l.slice(at)).join("\n")] as [string, string]; // biome-ignore format: a line
};
/** A sentence, however it was broken into lines. */
const flat = (s: TestSheet) => halves(s)[1].replace(/\s+/g, " ");

const RUN: RunRow = { ...PAST.runs[0]!, machine: PAST.machines.at(-1)!.name, endedAt: NOW, code: 0 };
/** Runs that a rule caught, on a machine unless it says otherwise. */
const caught = (rule: string, n: number, ms: number, o: Partial<RunRow> = {}): RunRow[] =>
  Array.from({ length: n }, (_, i) => {
    const at = NOW - HOUR - i * MINUTE;
    return { ...RUN, id: `${rule}${o.machine}${o.code}${i}`, rule, key: rule, at, endedAt: at + ms, ...o };
  });
const ROUTED: Past = {
  ...PAST,
  runs: [
    ...PAST.runs,
    ...caught("pnpm test", 11, 58_000),
    ...caught("pnpm test", 3, 9000, { machine: "here" }),
    ...caught("tsc", 7, 190_000),
    ...caught("node --test", 2, 1000, { code: 1 }),
  ],
};
const DESK: HandAccount = { name: "desk", owners: ["acme"], folders: [], host: "desk.lan", cpus: 12, memory: 32 };

for (const size of SIZES)
  for (const on of [ACCOUNT, PROJECT, LAPTOP])
    test(`${on.replace(/:.*/, "")} at ${size.join(" by ")}`, () => {
      const { s, text } = draw({ size, on, past: ROUTED });
      expect(text.replaceAll(process.env.HOME ?? "\0", "~")).toMatchSnapshot();
      expect(text).not.toMatch(/NaN|undefined|null|Infinity|\$0(?![.\d])/);
      // The keys have the last line, and there is a free one above them.
      expect(s.lines()[size[1] - 3]!.trim()).toBe("");
    });

test("the list has accounts, projects and the laptop, with the shown one marked, and a place for each", () => {
  const { s, spots } = draw({ on: PROJECT });
  const [list, details] = halves(s);
  expect(list).toMatch(/Accounts\s+work +suggestion\s+Projects\s+engine +work\s+› shop +work\s+This laptop/);
  expect(details).toMatch(/^.*\n.*\n.*\n› shop {3}~\/\.config\/heatpipe\/projects\/shop\.toml/);
  const rows = spots.flatMap((x) => ("setup" in x.is ? [{ ...x, is: x.is }] : []));
  expect(rows.map((x) => x.is.isOn)).toEqual([false, false, true, false]);
  for (const { x, y, w, is } of rows) {
    expect(s.lines()[y]!.slice(x, x + w)).toContain(is.setup === LAPTOP ? "This laptop" : /(\w+)(\.toml)?$/.exec(is.setup)![1]!); // biome-ignore format: a line
    expect(s.at(x, y).bg).toBe(is.isOn ? C.chosen : C.page);
  }
});

test("the first one that is shown is the account that is used most, for what History says of it", () => {
  const play = { ...base, account: "play" };
  const accounts = [{ ...WORK, name: "play" }, WORK];
  const { text } = draw({ status: { accounts: [play, base] }, setup: { accounts } });
  expect(text).toMatch(/› work/);
  expect(halves(draw({ setup: { accounts: [], projects: [] }, status: { accounts: [] } }).s)[1]).toContain("› This laptop"); // biome-ignore format: a line
  // One that was chosen and is gone by now.
  expect(draw({ on: "project:/gone.toml" }).text).toBe(draw().text);
});

test("the arrows go down the list and up again, also where it is longer than the window", () => {
  const projects = Array.from({ length: 40 }, (_, i) => listed(`p${String(i).padStart(2, "0")}`));
  for (const size of SIZES) {
    const seen: string[] = [];
    let on: string | undefined;
    for (let i = 0; i < 45; i++) {
      const { s, spots, v } = draw({ size, on, setup: { projects } });
      const at = spots.find((x) => "setup" in x.is && x.is.isOn)!;
      expect(at.h).toBe(1);
      expect(s.at(2, at.y).char).toBe("›");
      expect(at.y).toBeLessThan(size[1] - 3);
      seen.push("setup" in at.is ? at.is.setup : "");
      on = press(v, { name: "down" }, spots, NOW).view.setup!;
    }
    expect([...new Set(seen)]).toEqual([ACCOUNT, ...projects.map((p) => `project:${p.file}`), LAPTOP]);
  }
});

test("how many machines an account may have at once, and when another one comes and goes", () => {
  const one = draw({ size: [123, 38] });
  expect(one.text).toMatch(/At once +1 machine +commands wait while it is full/);
  const setup = { accounts: [{ ...WORK, maxMachines: 3, extraAfter: 8 }] };
  for (const size of SIZES.slice(2)) {
    const { s } = draw({ size, setup });
    expect(flat(s)).toMatch(/At once +up to 3 machines +one more for a wait of over 8 min/);
  }
});

test("a suggestion says how sure it is, what changes on both sides, and what to write", () => {
  for (const size of SIZES) {
    const { s, text } = draw({ size });
    const said = flat(s);
    expect(text).toMatch(/Idle time +10 min +→ +20 min +sure/);
    expect(said).toContain("$7 a month more for machines, 52 min less waiting");
    expect(said).toContain("idle_minutes = 20 under [accounts.work]");
    expect(text).toMatch(/Machine size +c-16 +→ +c-8 +sure/);
    expect(said).toContain("$13 a month less for machines, up to 52 min more waiting");
    expect(said).toContain('size = "c-8" under [accounts.work]');
    expect(said).toContain("The next start is from plain Ubuntu (3 minutes)");
    expect(s.find("suggestion") !== null || s.find("work ●") !== null).toBe(true);
  }
  const { s } = draw({ on: PROJECT });
  expect(colorOf(s, "suggestion")).toBe(C.good); // (seen from elsewhere too)
  for (const size of SIZES) {
    const account = "production-north";
    const past = { ...PAST, machines: PAST.machines.map((m) => ({ ...m, account })) };
    const setup = { accounts: [{ ...WORK, name: account }], projects: [] };
    const { s } = draw({ size, past, account: { account }, setup });
    expect(flat(s)).toContain("idle_minutes = 20 under [accounts.production-north]");
  }
});

test("a bar is as long as what it comes to, on one scale, with the one that is set marked", () => {
  const { s, text } = draw();
  const lineOf = (label: string) => s.lines().find((l) => new RegExp(` ${label} +█`).test(l))!;
  const long = (label: string) => [...lineOf(label)].filter((c) => c === "█").length;
  expect(long("10 min") / long("5 min")).toBeCloseTo(47.1 / 53.5, 1);
  expect(long("c-8") / long("10 min")).toBeCloseTo(24.2 / 47.1, 1);
  expect(text).toMatch(/› 10 min +█/);
  expect(text).toMatch(/› c-16 +█/);
  // The one that would suit better stands out from the others.
  const isBold = (label: string) => {
    const y = s.lines().indexOf(lineOf(label));
    return s.at(s.lines()[y]!.indexOf(` ${label} `) + 1, y).bold;
  };
  expect(["5 min", "10 min", "20 min", "c-8", "c-16"].map(isBold)).toEqual([false, false, true, true, false]);
  expect(text).toContain("not enough memory in 81 minutes");
  // What the colours mean stands beneath the bars there are, also when only the sizes have some.
  const learning = (x: Suiting): Suiting => {
    const its = x.of.get("work")!;
    return { ...x, of: new Map([["work", { ...its, idle: { ...its.idle!, advice: { is: "learning", days: 6 } } }]]) };
  };
  const lines = draw({ suiting: learning }).s.lines();
  expect(lines[lines.findIndex((l) => /█ machines +█ waiting/.test(l)) - 1]).toMatch(/c-16 +█/);
});

test("too early, nothing yet, and nothing to compare with are said in words", () => {
  const today = new Date(NOW).setHours(0, 0, 0, 0);
  const since = (days: number): Past => ({
    ...PAST,
    machines: PAST.machines.filter((m) => m.madeAt >= today - days * DAY),
    runs: PAST.runs.filter((r) => r.at >= today - days * DAY),
    minutes: PAST.minutes.filter((m) => m.at >= today - days * DAY),
  });
  const early = draw({ past: since(2) }).text;
  expect(early).toMatch(/Idle time +10 min +learning, [123] of 7 days/);
  expect(early).not.toMatch(/→|suggestion|under \[accounts/);
  const empty = draw({ past: EMPTY }).text;
  expect(empty).toMatch(/Idle time +10 min +learning, 0 of 7 days/);
  expect(empty).toMatch(/Machine size +c-16 +nothing to compare it with yet/);
  expect(empty).toMatch(/Longest run +6 h +no runs yet/);
  expect(empty).toMatch(/Machines +none this month/);
  expect(empty).not.toMatch(/NaN|undefined|null|Infinity/);
  // A daemon from before says neither the size nor which others there are.
  const old = draw({ account: { size: undefined, sizes: undefined, maxRunHours: undefined } }).text;
  expect(old).toContain("nothing to compare it with yet");
  expect(old).toMatch(/→ +20 min/);
  expect(old).not.toMatch(/NaN|undefined|null/);
  const only = [{ slug: "c-4", cpus: 4, memory: 8 * 2 ** 30, price: 0.125 }];
  const small = {
    ...PAST,
    machines: PAST.machines.map((m) => ({ ...m, size: "c-4", cpus: 4 })),
    minutes: PAST.minutes.map((m) => ({ ...m, most: 4, ram: 2 ** 30 })),
  };
  const alone = draw({ past: small, account: { size: "c-4", sizes: only } }).s;
  expect(flat(alone)).toContain("Machine size c-4 there is no smaller size to compare it with");
  expect(alone.toString()).not.toMatch(/c-4 .*fits you/);
  const unsure = (x: Suiting): Suiting => {
    const its = x.of.get("work")!;
    return { ...x, of: new Map([["work", { ...its, idle: { ...its.idle!, advice: { is: "unsure", value: 5 } } }]]) };
  };
  const { s } = draw({ suiting: unsure });
  expect(flat(s)).toContain("Idle time 10 min not sure yet 5 min would cost less, but not on enough days");
});

test("the money: about what the month will come to, or in red when the limit is or will be reached", () => {
  expect(draw().text).toMatch(/This month +\$20\.81 of \$50 {3}about \$\d+ by its end/);
  const tight = draw({ account: { limit: 25, maxRunHours: 0.05 } }).s;
  expect(colorOf(tight, /at this pace you will reach it on \d+ Jan/)).toBe(C.bad);
  expect(colorOf(tight, "the longest took 2 min 26 s")).toBe(C.bad);
  expect(draw({ account: { limit: 20 } }).text).toContain("the limit is reached");
  expect(draw({ account: { limit: 22.5 } }).text).toContain("$20.81 of $22.50");
});

test("the rest of an account: who may use it, what it has made, its image, its watcher and where its token is", () => {
  const { text } = draw();
  expect(text).toMatch(/Owners +acme\n/);
  expect(text).toMatch(/Folders +~\/films\n/);
  expect(text).toMatch(/Projects +engine, shop\n/);
  expect(text).toMatch(/Machines +\d+ this month {3}up for \d+ h/);
  expect(text).toMatch(/Saved image +10\.3 GB, 2 days old {3}holds shop\n/);
  expect(text).toMatch(/Watcher +none {3}heatpipe watcher on adds one/);
  expect(text).toMatch(/Token +in the keychain/);
  expect(text).toMatch(/16 CPUs, 32 GB, \$0\.50\/h/);
  expect(text).not.toContain("Also allowed");
  const watcher = { url: "https://x", ok: true, message: null, askedAt: NOW - HOUR };
  const at = (o: object) => draw({ account: { watcher: { ...watcher, ...o } } }).text;
  expect(at({})).toMatch(/Watcher +on {3}all well at 15:20/);
  expect(at({ askedAt: NOW - 3 * DAY })).toContain("all well on 9 Jan");
  expect(at({ ok: null })).toContain("not asked yet");
  const more = draw({
    setup: { allowed: [{ account: "work", repo: "github.com/friend/tool" }], tokens: { work: "/state/tokens/work" } },
  }).text;
  expect(more).toMatch(/Also allowed +github\.com\/friend\/tool/);
  expect(more).toMatch(/Token +in \/state\/tokens\/work/);
  const oracle = { ...WORK, cloud: "oracle" as const, region: "ap-mumbai-1", size: "e5-12-32", disk: 100 };
  const there = draw({ setup: { accounts: [oracle] } }).text;
  expect(there).toMatch(/› work {3}Oracle Cloud, ap-mumbai-1/);
  expect(there).toMatch(/Watcher +not needed {3}a machine there stops itself/);
  expect(there).toContain("100 GB disk");
  expect(there).toContain('size = "c-8" under [accounts.work]');
  expect(there).not.toContain("plain Ubuntu"); // (the kept disk fits every size there)
});

test("a machine whose cores are all busy a lot is said to be, though no bigger one is suggested", () => {
  const past = { ...PAST, minutes: PAST.minutes.map((m, i) => ({ ...m, most: i % 3 === 0 ? 16 : 8 })) };
  const { s, text } = draw({ past });
  expect(flat(s)).toMatch(/all 16 cores busy in 3\d% of its busy minutes/);
  expect(text).not.toContain("c-32");
});

test("an account that can't be asked, or has left config.toml, says so in the list too", () => {
  const trouble = { status: { accounts: [{ account: "work", error: "there is no token" }] } };
  for (const size of SIZES) {
    const { s, text } = draw({ size, ...trouble });
    expect(colorOf(s, "there is no token")).toBe(C.bad);
    expect(text).toMatch(size[0] < 97 ? /work ●/ : /work +needs you/);
    // What is written down is there all the same.
    expect(text).toMatch(/Idle time +10 min\n/);
  }
  const { s } = draw({ account: { needsYou: ["a machine is left over"] } });
  expect(colorOf(s, "a machine is left over")).toBe(C.bad);
  const watcher = { url: "https://x", ok: false, message: "403", askedAt: NOW };
  expect(draw({ account: { watcher } }).text).toContain("the watcher doesn't work: 403");
  // What one could do about its settings doesn't concern an account that isn't written down.
  const gone = draw({ setup: { accounts: [] } }).text;
  expect(gone).toMatch(/› work/);
  expect(gone).toContain("It is no longer in config.toml.");
  expect(gone).toMatch(/This month +\$20\.81/);
  expect(gone).not.toMatch(/suggestion|idle_minutes|Idle time|Owners|Folders/);
  const unread = draw({ setup: { accounts: null, mistake: "oh" } }).text;
  expect(unread).toContain("config.toml can't be read, see This laptop.");
  expect(unread).not.toMatch(/no longer in config|suggestion|idle_minutes|Owners|Folders|none yet/);
  const nobody = draw({ setup: { accounts: null, mistake: "oh" }, status: { accounts: [] } }).text;
  expect(nobody).toMatch(/Accounts +› This laptop\n +can't be read/);
});

test("a daemon that hasn't answered yet: what is written down, and nothing claimed of the rest", () => {
  const { text } = draw({ status: null });
  expect(text).toMatch(/Monthly limit +\$50/);
  expect(text).toMatch(/Machine size +c-16\n/);
  expect(text).toMatch(/Owners +acme/);
  expect(text).not.toMatch(/This month|Saved image|Watcher|Token|learning|needs you/);
  const project = draw({ status: null, on: PROJECT }).text;
  expect(project).not.toContain("needs you");
  expect(project).toMatch(/Prepared +in the saved image, 2 days old/); // (that is in the record)
  const own = draw({ status: null, on: "account:desk", setup: { accounts: [DESK] } }).text;
  expect(own).toMatch(/May use +12 CPUs, 32 GB/);
  expect(own).not.toMatch(/Now|connected|up\n/);
});

test("a machine of one's own: whether it is there, what may be used of it, and who takes over", () => {
  const accounts = [DESK, WORK];
  const projects = [listed("shop", { project: SHOP, accounts: ["desk", "work"] })];
  const k = accountOf(statusOf(FLEETS.one, NOW));
  const use = { version: "1", inUse: false, idleFor: 0, building: false, runs: [], load: k.machines[0]!.load };
  const holds = { bases: { "shop-0123abcd": "a" }, setup: {} };
  const hand = { name: "host:desk:desk.lan", up: true, use: { ...use, holds } };
  const see = (o: Options) => draw({ on: "account:desk", setup: { accounts, projects }, ...o }).text;
  const up = see({ status: { hands: [hand] } });
  expect(up).toMatch(/› desk {3}your machine, ssh desk\.lan/);
  expect(up).toMatch(/Now +up\n/);
  expect(up).toMatch(/May use +12 CPUs, 32 GB/);
  expect(up).toMatch(/Prepared +shop\n/);
  expect(up).toMatch(/After it +work {3}takes its commands while it is full or away/);
  expect(up).not.toMatch(/Idle time|Token/);
  expect(see({ status: { hands: [{ ...hand, up: false }] } })).toMatch(/Now +away {3}it doesn't answer/);
  expect(see({})).toMatch(/Now +not connected/);
  const { cpus: _, memory: __, ...open } = DESK;
  expect(see({ setup: { accounts: [open], projects }, status: { hands: [hand] } })).toMatch(/May use +16 CPUs, 32 GB/);
  // The project says where it is prepared, of the first place it goes to, and the order it goes by.
  const project = (o: Partial<Setup>, hands: Status["hands"]) =>
    draw({ on: PROJECT, setup: { accounts, projects, ...o }, status: { hands } }).text;
  expect(project({}, [hand])).toMatch(/Runs on +desk, then work/);
  expect(project({}, [hand])).toMatch(/Prepared +on desk\n/);
  expect(project({}, [])).toMatch(/Prepared +in the saved image/);
  expect(project({ images: {} }, [])).toMatch(/Prepared +not known while desk isn't connected\n/);
  const empty = { ...hand, use: { ...hand.use, holds: { bases: {}, setup: {} } } };
  expect(project({ images: {} }, [empty])).toMatch(/Prepared +not in a saved image yet\n/);
  const alone = [{ ...projects[0]!, accounts: ["desk"] }];
  expect(project({ images: {}, projects: alone }, [empty])).toMatch(/Prepared +not yet\n/);
});

test("a project: how often each routed command ran where, and all that is written down of it", () => {
  const { s, text } = draw({ on: PROJECT, past: ROUTED });
  expect(text).toMatch(/Repo +github\.com\/acme\/shop\n/);
  expect(text).toMatch(/In 30 days +\d+ runs, \d+ failed/);
  expect(text).toMatch(/Routed +on a machine +laptop\n/);
  expect(text).toMatch(/pnpm test +11 +58 s +3 +9 s\n/);
  expect(text).toMatch(/tsc +7 +3 min\n/);
  expect(text).toMatch(/node --test +2 +–\n/); // (none went well)
  expect(text).toMatch(/pnpm lint +none\n/);
  expect(text).toMatch(/ffmpeg +none\n/);
  // Each number ends beneath its heading.
  const [head, row] = [s.find("on a machine")!, s.find("58 s")!];
  expect(row.x + 4).toBe(head.x + "on a machine".length);
  expect(text).toMatch(/Stays local +under 5 s, or 20 s with no machine up\n/);
  expect(text).toMatch(/Prepared +in the saved image, 2 days old\n/);
  expect(text).toMatch(/Installed with +pnpm install --frozen-lockfile\n/);
  expect(text).toMatch(/Kept folders +~\/pnpm-store, .*\n/);
  expect(text).toMatch(/Tools +node 22\.23\.2\n/);
  expect(text).toMatch(/From Ubuntu +ffmpeg, jq, fonts-liberation\n/);
  expect(text).toMatch(/Script +shop\.sh\n/);
  expect(text).toMatch(/Not sent +\.codex\/, \/dump\.json\n/);
  expect(text).toMatch(/Variables +CI, REGION\n/);
  expect(text).not.toContain("in a taller window");
});

test("a project with next to nothing in its file, one with a mistake, and one that no account allows", () => {
  const engine = `project:${listed("engine").file}`;
  const plain = draw({ on: engine }).text;
  expect(plain).toMatch(/Routed +nothing {3}it has no \[route\] section/);
  expect(plain).toMatch(/Prepared +no {3}it has no \[base\] section/);
  const see = (o: Partial<ReturnType<typeof listed>>, more: Options = {}) =>
    draw({ on: engine, setup: { projects: [listed("engine", o)] }, ...more });
  const odd = see({ project: null, mistake: '"excluded" isn\'t a setting. Available settings: repo, folder, name' });
  expect(colorOf(odd.s, '"excluded" isn\'t a setting')).toBe(C.bad);
  expect(odd.text).toMatch(/engine +needs you/);
  expect(odd.text).not.toContain("Routed");
  const nobody = see({ accounts: [] });
  expect(flat(nobody.s)).toContain("No account allows it yet. To allow it, run heatpipe allow in its folder.");
  expect(nobody.text).toMatch(/engine +needs you/);
  // With a config.toml that can't be read that isn't known, so it isn't said of each project.
  const unread = draw({ on: engine, setup: { accounts: null, mistake: "oh", projects: [listed("engine", { accounts: [] })] } }); // biome-ignore format: a line
  expect(unread.text).not.toMatch(/engine +needs you|No account allows/);
  const base = { ...SHOP.base! };
  const failed = see(
    { project: { ...PLAIN, base, branch: "develop" } },
    { status: { broken: [{ project: "engine-0123abcd", error: "first\npnpm: not found" }] } },
  );
  expect(colorOf(failed.s, "It failed: pnpm: not found")).toBe(C.bad);
  expect(failed.text).toMatch(/From branch +develop/);
  expect(see({ project: { ...PLAIN, base } }).text).toMatch(/Prepared +not in a saved image yet/);
  const folder = see({ place: { root: `${process.env.HOME}/films`, origin: null } }).text;
  expect(folder).toMatch(/Folder +~\/films/);
});

test("runs on the laptop alone, no account at all, and values that somebody wrote where only names belong", () => {
  const runs = caught("pnpm test", 9, 4000, { machine: "here" });
  const here = draw({ on: PROJECT, past: { ...EMPTY, runs } }).text;
  expect(here).toMatch(/In 30 days +none on a machine\n/);
  expect(here).toMatch(/pnpm test +9 +4 s\n/);
  expect(draw({ on: PROJECT, past: EMPTY }).text).toMatch(/In 30 days +no runs\n/);
  // With no account it isn't a permission that is missing.
  const none = draw({ on: PROJECT, status: { accounts: [] }, setup: { accounts: [], projects: [listed("shop", { accounts: [] })] } }); // biome-ignore format: a line
  expect(none.text).toMatch(/Runs on +nothing yet {3}heatpipe init sets up an account/);
  expect(none.text).not.toMatch(/needs you|heatpipe allow/);
  // Where a permission can't be read either, that is said and nothing else.
  const mistake = "allowed.json isn't in the format that heatpipe wrote.";
  const odd = draw({ on: PROJECT, setup: { projects: [listed("shop", { accounts: [], mistake })] } }).text;
  expect(odd).toContain(mistake);
  expect(odd).not.toContain("No account allows it");
  const project = {
    ...{ ...SHOP, env: ["CI", "TOKEN=hunter2"] },
    base: {
      ...SHOP.base!,
      install: "NPM_TOKEN=hunter2 pnpm i",
      warm: "export A='hunter2 x' && B=\"hunter2\" pnpm test --reporter=dot",
    },
    route: { ...SHOP.route!, commands: ["KEY=hunter2 pnpm test"] },
  };
  const secret = draw({ on: PROJECT, setup: { projects: [listed("shop", { project })] } }).text;
  expect(secret).not.toContain("hunter2");
  expect(secret).toMatch(/Variables +CI, TOKEN\n/);
  expect(secret).toMatch(/Installed with +NPM_TOKEN=… pnpm i\n/);
  expect(secret).toMatch(/Warmed with +export A=… && B=… pnpm test --reporter=dot\n/);
});

test("which commands stay on the laptop, for each way it can be set", () => {
  const stays = (hereUnder: number, alwaysHereUnder: number, routing: Setup["routing"] = "on") => {
    const project = { ...SHOP, route: { ...SHOP.route!, hereUnder, alwaysHereUnder } };
    return draw({ on: PROJECT, setup: { routing, projects: [listed("shop", { project })] } }).text;
  };
  expect(stays(20_000, 0)).toMatch(/Stays local +under 20 s {3}with no machine up/);
  expect(stays(3000, 5000)).toMatch(/Stays local +under 5 s\n/);
  expect(stays(0, 0)).toMatch(/Stays local +nothing\n/);
  expect(stays(20_000, 500)).toContain("under 0.5 s, or 20 s with no machine up");
  expect(stays(0, 0, "off")).toContain("heatpipe is off on this laptop.");
  expect(stays(0, 0)).not.toContain("heatpipe is off");
});

test("projects without a configuration are named, and only those", () => {
  const { text } = draw();
  expect(text).toMatch(/Also ran\n? .*\n +ledger/);
  expect(halves(draw().s)[0].split("Also ran")[1]).not.toMatch(/shop|engine/);
  expect(draw({ past: EMPTY }).text).not.toContain("Also ran");
});

test("the laptop: routing, waiting, output, the check, and where things are", () => {
  const { s, text } = draw({ on: LAPTOP });
  expect(text).toMatch(/Routing +on {3}t turns heatpipe off\n/);
  expect(text).toMatch(/Ran locally +nothing that a setting could change/);
  expect(text).toMatch(/Waiting +20 cents a minute {3}for the suggestions/);
  expect(text).toMatch(/Output +last 200 lines, for a week/);
  expect(text).toMatch(/Check +every 15 minutes {3}last at 16:15/);
  expect(text).toMatch(/Record +~\/\.local\/state\/heatpipe/);
  expect(s.toString()).not.toContain("needs you");
  const other = (setup: Partial<Setup>) => draw({ on: LAPTOP, setup }).text;
  expect(other({ routing: "off" })).toMatch(/Routing +off {3}heatpipe is off\. t turns it on/);
  expect(other({ routing: null })).toMatch(/Routing +never switched on/);
  expect(other({ keepsOutput: false })).toMatch(/Output +not kept/);
  expect(other({ check: null })).toMatch(/Check +none/);
  expect(other({ check: { at: null } })).toMatch(/Check +every 15 minutes\n/);
});

test("what waiting counts as, in words, and a mistake in it", () => {
  for (const [costs, words] of [
    [0.2, "20 cents"],
    [0.01, "1 cent"],
    [0.015, "1.5 cents"],
    [1.5, "$1.50"],
    [0, "nothing"],
  ] as const)
    expect(draw({ on: LAPTOP, waitingCosts: costs }).text).toMatch(
      new RegExp(`Waiting +${words.replaceAll(/[.$]/g, "\\$&")} a minute`),
    );
  const mistake = "waiting_costs should be dollars, from 0 to 10";
  for (const size of SIZES) {
    const { s } = draw({ size, on: LAPTOP, mistake });
    expect(flat(s)).toContain(mistake);
    expect(colorOf(s, "waiting_costs")).toBe(C.bad);
    expect(s.toString()).not.toContain("a minute");
    expect(draw({ size, mistake }).text).toMatch(size[0] < 97 ? /This laptop ●/ : /This laptop {2}needs you/);
  }
});

test("a config.toml that can't be read is said of the laptop, and its accounts go on from what the daemon knows", () => {
  const mistake = 'accounts.work: "sizes" isn\'t a setting. Available settings: cloud, region, size';
  const error = `/there/config.toml, ${mistake}`;
  const status = { accounts: [base, { account: "config.toml", error }] };
  const { s, text } = draw({ on: LAPTOP, status, setup: { accounts: null, mistake } });
  expect(colorOf(s, 'accounts.work: "sizes"')).toBe(C.bad);
  expect(text).toMatch(/This laptop {2}needs you/);
  expect(text).toMatch(/\n {4}work\n/);
  expect(text).not.toContain("none yet");
});

test("why heavy commands stayed is said when a setting could change it, whatever is in the reason", () => {
  const stayed = Array.from({ length: 6 }, (_, i) => ({
    ...PAST.runs[0]!,
    ...{ id: `s${i}`, machine: "here", at: NOW - i * MINUTE, endedAt: NOW, because: "variable" },
    reason: `DATABASE_URL is set,\x1b[2J but it ${"and so on ".repeat(60)}`,
  }));
  for (const size of SIZES) {
    const { s } = draw({ size, on: LAPTOP, past: { ...PAST, runs: [...PAST.runs, ...stayed] } });
    expect(flat(s)).toMatch(/Ran locally 6 runs of shop: DATABASE_URL is set, but it .*…/);
  }
});

test("the file of what is shown is a link, and e opens it", () => {
  for (const size of SIZES)
    for (const [on, name, is] of [
      [ACCOUNT, "config.toml", false],
      [PROJECT, "shop.toml", true],
      [LAPTOP, "config.toml", true],
    ] as const) {
      const { s, spots, v } = draw({ size, on });
      expect(s.lines()[size[1] - 2]).toContain(`e open ${name}`);
      const act = press(v, { name: "e" }, spots, NOW).act;
      expect(act).toEqual({ open: on === PROJECT ? listed("shop").file : setupOf(NOW).file! });
      const spot = spots.find((x) => "open" in x.is)!;
      if (!is) continue;
      expect(s.lines()[spot.y]!.slice(spot.x, spot.x + spot.w)).toMatch(
        new RegExp(`^[~…].*${name.replace(".", "\\.")}$`),
      );
      const links = [spot.x - 1, spot.x, spot.x + spot.w - 1, spot.x + spot.w].map((x) => s.at(x, spot.y).link);
      expect(links).toEqual([false, true, true, false]);
    }
  // One that is far away is cut at its beginning: its name is what one looks for.
  const far = `/home/some/${"a-long-folder/".repeat(12)}config.toml`;
  expect(draw({ size: [80, 24], on: LAPTOP, setup: { file: far } }).text).toMatch(
    /Config file +….*older\/config\.toml$/m,
  );
  const none = draw({ on: LAPTOP, setup: { file: null, accounts: [], projects: [] }, status: { accounts: [] } });
  expect(none.text).not.toMatch(/Config file|e open/);
  expect(none.text).toMatch(/Accounts +none yet {3}heatpipe init sets one up/);
  expect(none.spots.some((x) => "open" in x.is)).toBe(false);
});

test("in a low window the least important goes, and it says how much", () => {
  const low = draw({ size: [97, 24], on: PROJECT, past: ROUTED });
  const left = Number(/(\d+) more lines in a taller window/.exec(low.text)![1]);
  expect(left).toBeGreaterThan(3);
  for (const kept of ["Runs on", "In 30 days", "pnpm test", "Prepared", "e open shop.toml"])
    expect(low.text).toContain(kept);
  expect(low.text).not.toContain("Kept folders");
  // Nothing goes without being counted.
  const labels = (text: string) => halves({ lines: () => text.split("\n") } as TestSheet)[1].split("\n").filter((l) => l.trim()).length; // biome-ignore format: a line
  const all = draw({ size: [97, 60], on: PROJECT, past: ROUTED }).text;
  expect(labels(all) - labels(low.text)).toBe(left - 1); // (and a line that says so)
  // Whatever is there, and however much of it, nothing lies over anything else and the keys stay. (The sheet is strict.)
  const long = Array.from({ length: 60 }, (_, i) => `packages/number-${i}/node_modules`);
  const project = {
    ...SHOP,
    base: { install: "x ".repeat(300), warm: "y".repeat(300), packages: long, kept: long, deps: long },
    route: { ...SHOP.route!, commands: long, needs: long, brings: long },
  };
  for (const [w, h] of [...SIZES, [80, 30], [100, 24], [300, 90]] as const)
    for (const on of [ACCOUNT, PROJECT, LAPTOP]) {
      const setup = { projects: [listed("shop", { project, accounts: long, mistake: "z ".repeat(400) })], mistake: "oh ".repeat(200) }; // biome-ignore format: a line
      const { s } = draw({ size: [w, h], on, setup, account: { needsYou: ["n ".repeat(200), "m ".repeat(200)] } });
      expect(s.lines()[h - 2]).toMatch(/↑↓ choose .*q quit/);
      expect(s.lines()[h - 3]!.trim()).toBe("");
      for (const l of s.lines()) expect(l.slice(w - 4).trim()).toBe("");
    }
});

test("a sentence is broken between words, and a list says how many more there are", () => {
  expect(wrap("one two three", 7)).toEqual(["one two", "three"]);
  expect(wrap("one two three four", 7, 2)).toEqual(["one two", "three …"]);
  expect(wrap("abcdefghij k", 5)).toEqual(["abcd…", "k"]);
  expect(wrap("", 5)).toEqual([]);
  expect(some(["a", "b", "c"], 7)).toBe("a, b, c");
  expect(some(["aaa", "bbb", "ccc"], 12)).toBe("aaa, 2 more");
  expect(some(["abcdefgh"], 5)).toBe("abcd…");
  expect(some(["日本", "b"], 7)).toBe("日本, b");
});
