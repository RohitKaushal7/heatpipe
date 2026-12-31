import type { CloudAccount, Listed, ProjectConfig } from "../src/laptop/config.ts";
import type { MinuteRow, Past, PastMachine, RunRow } from "../src/laptop/db.ts";
import type { Status, Waiting } from "../src/laptop/messages.ts";
import type { Where } from "../src/laptop/where.ts";
import type { Load, RunLoad, Use } from "../src/shared/protocol.ts";
import type { Setup } from "../src/status/setup.ts";

// Made-up machines and runs in the shape the daemon and the record have them, for the tests of the screens and for pictures of them.
// Everything is worked out from `now`, so a drawing is the same each time.

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const GB = 2 ** 30;

/** Always the same numbers, from 0 to 1. */
export function dice(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

type Going = Record<"id" | "command" | "project", string> &
  Record<"ago" | "cores" | "gb", number> & {
    on: number[];
    /** It was told to use so many CPUs. */
    cpus?: number;
  } & Partial<Where>;
export type Box = {
  name: string;
  size: string;
  cpus: number;
  gb: number;
  /** How long ago it was made, and how long that took. */
  ago: number;
  boot: number;
  own?: boolean;
  state?: "starting" | "up" | "saving" | "maybe";
  idleFor?: number;
  building?: boolean;
  silentFor?: number;
  /** It is there because the first one was full. */
  extra?: boolean;
  /** A runner from before it measured anything. */
  old?: boolean;
  runs?: Going[];
  waits?: { command: string; project: string; for: number; why: "machine" | "base" }[];
  /** What waits for room on it, in its order. */
  queue?: (Partial<Where> & {
    command: string;
    project: string;
    for: number;
    gb: number;
    ms: number | null;
    lacks: "memory" | "cpus" | "turn";
    cpus?: number;
  })[];
};
const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);
const project = (name: string) => `${name}-0123abcd`;
/** How a load went up and down over the last steps. */
const wave = (steps: number, top: number, seed: number) => {
  const roll = dice(seed);
  return range(steps).map(() => Math.round(top * (0.55 + 0.45 * roll()) * 1000) / 1000);
};

function loadOf(b: Box): Load {
  const runs = b.runs ?? [];
  const cores = range(b.cpus).map((core) => {
    const sum = runs.reduce((s, r) => s + (r.on.includes(core) ? r.cores / r.on.length : 0), 0.01);
    return Math.min(1, Math.round(sum * 1000) / 1000);
  });
  const steps = Math.min(30, Math.max(1, Math.floor((b.ago - b.boot) / (5 * SECOND))));
  const used = cores.reduce((s, c) => s + c, 0);
  const gb = 1.3 + runs.reduce((s, r) => s + r.gb, 0);
  const recent = wave(steps, used, b.cpus).map((c, i): [number, number] => {
    const going = runs.filter((r) => r.ago >= (steps - 1 - i) * 5 * SECOND);
    return [going.length > 0 ? c : 0.1, Math.round((1.3 + going.reduce((s, r) => s + r.gb, 0)) * GB)];
  });
  return { cores, ram: Math.round(gb * GB), ramOf: b.gb * GB, recent, minutes: [], minutesAgo: 0 };
}
const runLoad = (r: Going): RunLoad => ({
  ...{ cores: r.cores, ram: Math.round(r.gb * GB), on: r.on },
  recent: wave(Math.min(30, Math.max(1, Math.ceil(r.ago / (5 * SECOND)))), r.cores, r.command.length),
});
const useRuns = (b: Box): Use["runs"] =>
  (b.runs ?? []).map((r) => ({
    ...{ id: r.id, project: project(r.project), state: "running" as const, for: r.ago },
    ...(b.old ? {} : { load: runLoad(r) }),
  }));
const row = (o: Partial<RunRow> & { id: string; machine: string; command: string; at: number }): RunRow => ({
  ...{ project: project("shop"), pid: 1, pidStart: "1", endedAt: null, code: null, cpuMs: null, ram: null },
  ...{ rule: null, key: null, because: null, reason: null, cpus: null },
  ...o,
});

const CARGO: Going = { id: "7be2f4", command: "cargo build --release", project: "engine", ago: 21 * SECOND, cores: 6.6, gb: 4.9, on: [0, 1, 4, 5, 8, 9, 12] }; // biome-ignore format: one thing a line
const WEB: Going = { id: "12d5c9", command: "pnpm test packages/web", project: "shop", ago: 9 * SECOND, cores: 3.4, gb: 2.1, on: [2, 3, 6, 7, 10] }; // biome-ignore format: one thing a line
const FILM: Going = { id: "f86a3b", command: "ffmpeg -i take-4.mov -preset slow out.mp4", project: "reel", ago: 64 * SECOND, cores: 5.1, gb: 1.9, on: [11, 13, 14, 15] }; // biome-ignore format: one thing a line
const TRAIN: Going = { id: "b05e61", command: "python train.py --epochs 3", project: "forecast", ago: 108 * SECOND, cores: 2.8, gb: 38, on: [0, 1, 2] }; // biome-ignore format: one thing a line

const K3: Box = { name: "heatpipe-kvqmna", size: "c-16", cpus: 16, gb: 32, ago: 226 * SECOND, boot: 43 * SECOND, runs: [CARGO, WEB, FILM] }; // biome-ignore format: one thing a line
/** Two large runs, and three more commands that wait for room. */
const PLATFORM: Going = { id: "c1aa07", command: "pnpm test packages/platform", project: "shop", ago: 171 * SECOND, cores: 8.1, gb: 13.1, on: range(10) }; // biome-ignore format: one thing a line
const CORE: Going = { id: "e90b14", command: "pnpm test packages/core", project: "shop", ago: 96 * SECOND, cores: 6.2, gb: 12.4, on: range(6, 10) }; // biome-ignore format: one thing a line
const FULL: Box = {
  ...{ name: "heatpipe-kvqmna", size: "c-16", cpus: 16, gb: 32, ago: 14 * MINUTE, boot: 47 * SECOND, runs: [PLATFORM, CORE] }, // biome-ignore format: a line
  queue: [
    { command: "pnpm test packages/reel", project: "shop", for: 95 * SECOND, gb: 13, ms: 30 * SECOND, lacks: "cpus" },
    { command: "cargo build --release", project: "engine", for: 40 * SECOND, gb: 9.2, ms: 4 * MINUTE, lacks: "memory" },
    { command: "bun run render.ts", project: "reel", for: 12 * SECOND, gb: 8, ms: null, lacks: "turn" },
  ],
};
const NEW: Box = { name: "heatpipe-xhdwtr", size: "c-8", cpus: 8, gb: 16, ago: 12 * SECOND, boot: 44 * SECOND, state: "starting", waits: [{ command: "go test ./...", project: "ledger", for: 11 * SECOND, why: "machine" }] }; // biome-ignore format: one thing a line
const OWN: Box = { name: "attic", size: "", cpus: 12, gb: 64, ago: 3 * DAY, boot: 0, own: true, runs: [TRAIN] };
const shard = (id: string, n: number, on: number, cores: number, gb: number): Going => ({ id, command: `pnpm test --shard ${n}/2`, project: "shop", ago: 52 * SECOND, cores, gb, on: range(on) }); // biome-ignore format: one thing a line
const MANY: Box[] = [
  { name: "heatpipe-wmfrtb", size: "c-32", cpus: 32, gb: 64, ago: 22 * MINUTE, boot: 47 * SECOND, runs: [shard("3f00c1", 1, 26, 21, 19)] }, // biome-ignore format: one thing a line
  {
    name: "heatpipe-bqznsk",
    size: "g-8",
    cpus: 8,
    gb: 32,
    ago: 15 * MINUTE,
    boot: 44 * SECOND,
    runs: [],
    building: true,
  },
  { name: "heatpipe-txpdgh", size: "c-48", cpus: 48, gb: 96, ago: 5 * MINUTE, boot: 51 * SECOND, runs: [shard("5c77e0", 2, 44, 37, 31)] }, // biome-ignore format: one thing a line
  { name: "heatpipe-mjgvcd", size: "c-4", cpus: 4, gb: 8, ago: 11 * MINUTE, boot: 39 * SECOND, idleFor: 6 * MINUTE },
];
export const FLEETS = { one: [K3], three: [K3, NEW, OWN], seven: [K3, NEW, OWN, ...MANY], none: [], full: [FULL] } satisfies Record<string, Box[]>; // biome-ignore format: one thing a line

/** The same with a second account, which has the machines of these names. */
export function inTwo(s: Status, its: string[], account = "rohitkaushal7"): Status {
  const [first] = s.accounts as Extract<Status["accounts"][number], { spent: number }>[];
  const [here, there] = [false, true].map((is) => first!.machines.filter((m) => its.includes(m.name) === is));
  const second = { ...first!, account, machines: there!, spent: 0.031, image: null };
  const waiting = s.waiting?.map((w) => (there!.some((m) => m.state === "starting") ? { ...w, account } : w));
  return { ...s, accounts: [{ ...first!, machines: here! }, second], waiting };
}
/** What the daemon would say of these machines. */
export function statusOf(boxes: Box[], now: number, o: Partial<Status> = {}): Status {
  const cloud = boxes.filter((b) => !b.own);
  const machines = cloud.map((b) => {
    const { name, size, cpus, state = "up" } = b;
    const isUp = state === "up";
    const why = b.runs?.length ? "in use" : b.building ? "building a base" : isUp ? "idle" : state === "maybe" ? "being deleted" : state; // biome-ignore format: one after the other
    return {
      ...{
        name,
        size,
        madeAt: now - b.ago,
        state,
        why,
        cpus,
        memory: b.gb * GB,
        silentFor: b.silentFor,
        extra: b.extra,
      },
      goesAt: why === "idle" ? now + 10 * MINUTE - (b.idleFor ?? 0) : null,
      ...(isUp ? { readyAt: now - b.ago + b.boot, runs: useRuns(b), load: b.old ? undefined : loadOf(b) } : {}),
    };
  });
  const account = {
    ...{ account: "work", strays: [], needsYou: [], spent: 20.807, limit: 50, watcher: null },
    ...{ size: "c-16", idleMinutes: 10, maxRunHours: 6 },
    sizes: [4, 8, 16].map((n) => ({ slug: `c-${n}`, cpus: n, memory: n * 2 * GB, price: n / 32 })),
  };
  const use = (b: Box): Use => ({
    ...{ version: "1", inUse: Boolean(b.runs?.length), idleFor: b.idleFor ?? 0, building: false },
    ...{ holds: { bases: {}, setup: {} }, runs: useRuns(b), load: b.old ? undefined : loadOf(b) },
  });
  const host = (b: Box) => (b.own ? `host:mine:${b.name}` : b.name);
  return {
    accounts: [{ ...account, machines, image: { madeAt: now - 2 * DAY, bytes: 10.3e9 } }],
    hands: boxes.filter((b) => b.own).map((b) => ({ name: host(b), up: !b.silentFor, use: use(b) })),
    ...{ broken: [], kept: [], last: [], live: true },
    running: boxes.flatMap((b) =>
      (b.runs ?? []).map((r) =>
        row({
          ...{ id: r.id, machine: host(b), command: r.command, project: project(r.project), at: now - r.ago },
          ...{ cpus: r.cpus ?? null, root: r.root, folder: r.folder, branch: r.branch },
        }),
      ),
    ),
    waiting: boxes.flatMap((b): Waiting[] => [
      ...(b.waits ?? []).map((w) => ({
        ...{ ...w, project: project(w.project), account: "work" },
        machine: w.why === "base" ? b.name : null,
      })),
      ...(b.queue ?? []).map(({ command, gb, ms, lacks, ...w }, i) => ({
        ...{
          command,
          project: project(w.project),
          account: "work",
          machine: host(b),
          for: w.for,
          cpus: w.cpus,
          ...{ root: w.root, folder: w.folder, branch: w.branch },
          why: "machine" as const,
        },
        room: { nth: i + 1, lacks, needs: gb * GB, free: 3 * GB, ms },
      })),
    ]),
    ...o,
  };
}

export const COMMANDS = [
  { command: "pnpm test packages/core", project: "shop", base: 19, cores: 5.2, fail: 0.13, weight: 9 },
  { command: "tsc --noEmit", project: "shop", base: 21, cores: 1.4, fail: 0.18, weight: 8 },
  { command: "pnpm test packages/web", project: "shop", base: 13, cores: 3.4, fail: 0.07, weight: 5 },
  { command: "cargo build --release", project: "engine", base: 74, cores: 6.8, fail: 0.05, weight: 3 },
  { command: "go test ./...", project: "ledger", base: 24, cores: 6.1, fail: 0.04, weight: 3 },
  { command: "ffmpeg -preset slow", project: "reel", base: 118, cores: 7.7, fail: 0, weight: 1.6 },
];
/** A record of so many days up to now, with the machines that are up. As from heatpipe's own, one machine at a time. */
export function pastOf(boxes: Box[], now: number, n = 30): Past {
  const roll = dice(77);
  const today = new Date(now).setHours(0, 0, 0, 0);
  const total = COMMANDS.reduce((s, c) => s + c.weight, 0);
  const runs: RunRow[] = [];
  for (let ago = n - 1; ago >= 0; ago--) {
    const weekday = new Date(today - ago * DAY + 12 * HOUR).getDay();
    const keen = weekday === 0 ? 0.12 : weekday === 6 ? 0.3 : 0.95;
    for (const [from, to, much] of [
      [10, 13.2, 0.9],
      [14.6, 19.2, 1.2],
      [21.6, 23.8, 0.6],
    ] as const) {
      // biome-ignore format: one line
      if (roll() > keen * 0.62) continue;
      let t = (from + roll() * 0.9) * HOUR;
      const end = Math.min(to * HOUR, t + (0.3 + roll() * 1.5) * HOUR);
      while (t < end) {
        for (let burst = 1 + Math.floor(roll() * 5 * much * keen); burst > 0; burst--) {
          let pick = roll() * total;
          const which = COMMANDS.find((c) => {
            pick -= c.weight;
            return pick <= 0;
          })!;
          const slower = which === COMMANDS[0] && ago < 5 ? 1.35 : 1;
          const ms = Math.round(which.base * slower * (0.82 + roll() * 0.42) * SECOND);
          const at = Math.round(today - ago * DAY + t);
          const cpuMs = Math.round(ms * which.cores * (0.85 + roll() * 0.3));
          if (at + ms < now - 8 * MINUTE)
            runs.push(
              row({
                ...{ id: `r${runs.length}`, machine: "", command: which.command, project: project(which.project), at },
                ...{
                  endedAt: at + ms,
                  code: roll() < which.fail ? 1 : 0,
                  cpuMs,
                  ram: Math.round((0.5 + roll() * 5) * GB),
                },
              }),
            );
          t += ms * (0.35 + roll() * 0.9) + 8 * SECOND;
        }
        t += 40 * SECOND + roll() ** 3 * 1500 * SECOND;
      }
    }
  }
  const machines: PastMachine[] = [];
  const minutes: MinuteRow[] = [];
  let left = Number.NEGATIVE_INFINITY;
  const letters = "bcdfghjkmnpqrstvwxz";
  for (const r of runs) {
    if (r.at > left) {
      const boot = Math.round((roll() < 0.055 ? 168 + roll() * 40 : 37 + roll() * 15) * SECOND);
      const name = `heatpipe-${range(6).map(() => letters[Math.floor(roll() * letters.length)]).join("")}`; // biome-ignore format: one line
      machines.push({
        ...{ name, account: "work", size: "c-16", price: 0.5, madeAt: r.at - boot, readyAt: r.at, goneAt: 0 },
        ...{ why: roll() < 0.09 ? "asked to" : "idle", from: boot > 100 * SECOND ? "plain" : "image" },
        ...{ cpus: 16, memory: 32 * GB },
      });
    }
    const m = machines.at(-1)!;
    r.machine = m.name;
    left = Math.max(left, r.endedAt! + 10 * MINUTE);
    m.goneAt = left;
  }
  for (const m of machines) {
    const its = runs.filter((r) => r.machine === m.name);
    for (let at = m.readyAt!; at + MINUTE <= m.goneAt!; at += MINUTE) {
      const cores = its.reduce((s, r) => {
        const both = Math.min(at + MINUTE, r.endedAt!) - Math.max(at, r.at);
        return s + (Math.max(0, both) * (r.cpuMs! / (r.endedAt! - r.at))) / MINUTE;
      }, 0.02);
      const most = Math.min(16, cores * 1.4);
      minutes.push({
        machine: m.name,
        at,
        cores: Math.min(16, cores),
        most,
        ram: Math.round((1.3 + cores * 0.8) * GB),
      });
    }
  }
  for (const b of boxes.filter((x) => !x.own)) {
    const readyAt = b.state === "starting" ? null : now - b.ago + b.boot;
    machines.push({
      ...{
        name: b.name,
        account: "work",
        size: b.size,
        price: b.cpus / 32,
        madeAt: now - b.ago,
        readyAt,
        goneAt: null,
      },
      ...{ why: null, from: "image", cpus: b.cpus, memory: b.gb * GB },
    });
  }
  const images = [
    { account: "work", madeAt: now - 20 * DAY, goneAt: now - 2 * DAY, bytes: 9.8e9 },
    { account: "work", madeAt: now - 2 * DAY, goneAt: null, bytes: 10.3e9 },
  ];
  return { machines, runs: [...runs, ...statusOf(boxes, now).running], minutes, routing: [], images };
}

const HOME = process.env.HOME ?? "";
export const WORK: CloudAccount = {
  ...{ name: "work", owners: ["acme"], folders: [`${HOME}/films`], cloud: "digitalocean", region: "blr1" },
  ...{ size: "c-16", monthlyLimit: 50, idleMinutes: 10, maxRunHours: 6 },
};
export const PLAIN: ProjectConfig = {
  ...{ name: "", exclude: [], env: [], branch: "main", base: null, tools: null, route: null, file: null },
};
/** A project with everything that can be written down about one. */
export const SHOP: ProjectConfig = {
  ...{ ...PLAIN, name: "shop", exclude: [".codex/", "/dump.json"], env: ["CI", "REGION"] },
  base: {
    ...{ install: "pnpm install --frozen-lockfile", warm: "pnpm test packages/core && pnpm exec tsc --noEmit" },
    ...{ packages: ["node_modules", "*/*/node_modules"], deps: ["pnpm-lock.yaml", "package.json", "patches/*"] },
    kept: ["~/pnpm-store", "~/.cache/shop", "/tmp/shop-media", "/tmp/shop-compiled", "~/.cache/shop-types"],
  },
  tools: { versions: { node: "22.23.2" }, apt: ["ffmpeg", "jq", "fonts-liberation"], script: "echo hello" },
  route: {
    ...{ commands: ["pnpm test", "tsc", "node --test", "pnpm lint"], renders: ["ffmpeg"], needs: [], brings: [] },
    ...{ hereUnder: 20_000, alwaysHereUnder: 5000, maxSend: 10_000_000 },
  },
};
const PROJECTS = `${HOME}/.config/heatpipe/projects`;
export const listed = (name: string, o: Partial<Listed> = {}): Listed => ({
  ...{ name, key: `${name}-0123abcd`, file: `${PROJECTS}/${name}.toml`, accounts: ["work"], script: null },
  ...{ place: { root: "", origin: `github.com/acme/${name}` }, project: { ...PLAIN, name }, mistake: null },
  ...o,
});
/** What is written down for them. */
export const setupOf = (now: number, o: Partial<Setup> = {}): Setup => ({
  ...{ file: `${HOME}/.config/heatpipe/config.toml`, accounts: [WORK], mistake: null, allowed: [], tokens: {} },
  projects: [listed("engine"), listed("shop", { project: SHOP, script: "shop.sh" })],
  ...{
    images: { work: { madeAt: now - 2 * DAY, bases: ["shop-0123abcd"] } },
    routing: "on",
    keepsOutput: true,
    check: { at: now - 5 * MINUTE },
  },
  record: `${HOME}/.local/state/heatpipe`,
  ...o,
});
