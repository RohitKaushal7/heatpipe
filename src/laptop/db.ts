import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Holds, Load } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";
import type { Box } from "./box.ts";
import type { CloudAccount, Place } from "./config.ts";
import type { Guess } from "./decide.ts";
import type { MachineEntry } from "./rules.ts";
import type { Where } from "./where.ts";

export type ImageEntry = {
  name: string;
  account: string;
  id: string | null;
  state: "saving" | "ready";
  madeAt: number;
  bytes: number;
  /** In GB: a machine with a smaller disk can't start from it. */
  minDisk: number;
  region: string;
  holds: Holds;
  /** A machine made from it never answered. */
  bad?: boolean;
};
export type BrokenRow = { project: string; base: string; error: string; at: number };
export type WatcherRow = { url: string; ok: boolean | null; message: string | null; askedAt: number };
export type RunRow = {
  id: string;
  machine: string;
  project: string;
  command: string;
  /** The command on the laptop that waits for it. A process id is used again, so its start time goes with it. */
  pid: number;
  pidStart: string;
  at: number;
  endedAt: number | null;
  code: number | null;
  /** The CPU time it used, and the most memory it had, in bytes. Null when the machine didn't say. */
  cpuMs: number | null;
  ram: number | null;
  /** Of a command that the project calls heavy: the rule, what tells it from others, and why it ran there or here, as a word
   * and in words. Null for all others, and `because` too for one that was sent by hand. */
  rule: string | null;
  key: string | null;
  because: string | null;
  reason: string | null;
  /** How many CPUs it may use, if it was told to use fewer than there are. */
  cpus: number | null;
  /** How many CPUs there were for it. */
  seat?: number | null;
  /** Where it was started: see Where. Null for those from before that was noted. */
  root?: string | null;
  folder?: string | null;
  branch?: string | null;
};
/** What is known of a run when it begins. */
export type NewRun = Pick<RunRow, "id" | "machine" | "project" | "command" | "pid" | "pidStart" | "at"> &
  Partial<RunRow>;
/** Where a heavy command ran when it wasn't on a machine. */
export const HERE = "here";
/** What a command needs on a machine, by the record. Null: nobody knows. */
export type Needs = {
  /** On average over a run that has them to itself. */
  cores: number | null;
  /** In bytes, at most. */
  ram: number | null;
  /** How long it usually takes. */
  ms: number | null;
  /** The longest of its last three runs, if it had three. */
  longest: number | null;
  /** It goes by runs of this very command. */
  isKnown: boolean;
  /** How many CPUs it had for that, if it takes as many as there are, with memory for each: tests that run side by side need four times as
   * much on four times the CPUs. Null for all others. */
  seat: number | null;
};

/** A machine of heatpipe's as it was, or is. What wasn't noted at the time is null. */
export type PastMachine = {
  name: string;
  account: string;
  size: string;
  /** Dollars an hour. */
  price: number;
  madeAt: number;
  readyAt: number | null;
  goneAt: number | null;
  why: string | null;
  from: "image" | "plain" | null;
  cpus: number | null;
  /** In bytes. */
  memory: number | null;
};
/** A minute of a machine, from `at` on: its cores in use, the most of them, and the most memory in use, in bytes. */
export type MinuteRow = { machine: string; at: number; cores: number; most: number; ram: number };
export type Past = {
  machines: PastMachine[];
  runs: RunRow[];
  minutes: MinuteRow[];
  /** Each time heavy commands were switched to go to a machine by themselves, or not to, the oldest first, from the beginning. */
  routing: { at: number; isOn: boolean }[];
  /** Saved images, from when they were made: what they cost is part of the bill. */
  images: PastImage[];
};
/** `account`: null for those from before that was noted. */
export type PastImage = { account: string | null; madeAt: number; goneAt: number | null; bytes: number };

export const IMAGE_PRICE = 0.06; // dollars per GB and month
export const MONTH = 30 * 24 * 3_600_000; // (as clouds bill one, give or take a day)
const RETRY = 3_600_000;
const LEAST = 60_000; // the cloud bills at least a minute

/** It wasn't stopped before it was done, by whoever. */
const ITS_OWN_END = "endedAt is not null and code is not null and code not in (125, 130, 137, 143)";
/** One that has more than this part of the CPUs in use takes as many as there are. */
const ALL = 0.6;
/** Under so many commands nothing is known of a kind. */
const KIND = 5;
const middle = (all: number[]): number => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)]!;
/** Of most: three quarters take less. */
const usual = (all: number[]): number => all.toSorted((a, b) => a - b)[Math.floor(all.length * 0.75)]!;

/** What heatpipe remembers: every machine and image it made, the runs, and what they cost. Each change is one transaction, seen
 * at once by other processes and kept through a crash, so no process ever holds it for longer than a change takes. */
export type Db = ReturnType<typeof openDb>;

export function openDb(stateRoot: string) {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  chmodSync(stateRoot, 0o700);
  const db = new Database(path.join(stateRoot, "heatpipe.db"), { create: true, strict: true });
  db.run("pragma busy_timeout = 5000");
  db.run("pragma journal_mode = wal");
  db.run("pragma synchronous = full");
  // A machine's row stays when it is gone, for its cost and so that its name is never used again.
  db.run(`create table if not exists machines (
    name text primary key, account text not null, price real not null, made_at integer not null,
    entry text not null, gone_at integer, why text)`);
  db.run("create table if not exists images (name text primary key, account text not null, entry text not null)");
  // What is gone of them, for what it cost.
  db.run(
    "create table if not exists goneImages (madeAt integer not null, goneAt integer not null, bytes integer not null)",
  );
  db.run(`create table if not exists runs (
    id text primary key, machine text not null, project text not null, command text not null,
    pid integer not null, pidStart text not null, at integer not null, endedAt integer, code integer)`);
  const addColumn = (table: string, name: string, type: string) => {
    const has = () => db.query(`select 1 from pragma_table_info('${table}') where name = '${name}'`).get() !== null;
    if (has()) return;
    try {
      db.run(`alter table ${table} add column ${name} ${type}`);
    } catch (e) {
      if (!has()) throw e; // (another process was a moment quicker)
    }
  };
  for (const name of ["rule", "key", "because", "reason", "root", "folder", "branch"]) addColumn("runs", name, "text");
  addColumn("goneImages", "account", "text"); // (not known of those from before)
  for (const name of ["cpuMs", "ram", "cpus", "seat"]) addColumn("runs", name, "integer");
  db.run("create table if not exists routing (at integer not null, isOn integer not null)");
  db.run(`create table if not exists minutes (
    machine text not null, at integer not null, cores real not null, most real not null, ram integer not null,
    primary key (machine, at)) without rowid`);

  db.run(
    "create table if not exists daemon (one integer primary key check (one = 1), pid integer not null, start text not null)",
  );

  db.run("create table if not exists accounts (name text primary key, settings text not null)");
  db.run(`create table if not exists watchers (
    account text primary key, url text not null, ok integer, message text, askedAt integer not null)`);
  db.run("create table if not exists teams (account text primary key, id text not null, name text not null)");
  db.run("create table if not exists said (what text primary key)");
  db.run(
    "create table if not exists wrote (path text primary key, size integer not null, mtimeMs real not null, at integer not null)",
  );
  db.run("create table if not exists broken (project text primary key, base text not null, error text not null)");
  addColumn("broken", "at", "integer not null default 0");

  db.run(
    "create table if not exists places (root text primary key, project text not null, origin text, at integer not null)",
  );
  db.run("create table if not exists boxes (account text primary key, box text not null)");

  type Row = { entry: string };
  const entries = <T>(rows: Row[]) => rows.map((r) => JSON.parse(r.entry) as T);
  /** Reads, changes and writes back an entry with nobody in between. */
  const change = <T extends object>(table: "machines" | "images", name: string, c: Partial<T>) =>
    db
      .transaction(() => {
        const where = table === "machines" ? "name = $name and gone_at is null" : "name = $name";
        const row = db.query<Row, { name: string }>(`select entry from ${table} where ${where}`).get({ name });
        if (!row) throw new Error(`${name} isn't in heatpipe's record`);
        const entry = JSON.stringify({ ...JSON.parse(row.entry), ...c });
        db.query(`update ${table} set entry = $entry where name = $name`).run({ entry, name });
      })
      .immediate();

  return {
    machines(account?: string): MachineEntry[] {
      const all = entries<MachineEntry>(
        db.query<Row, []>("select entry from machines where gone_at is null order by made_at, name").all(),
      );
      return account === undefined ? all : all.filter((m) => m.account === account);
    },
    machine(name: string): MachineEntry | null {
      const row = db
        .query<Row, { name: string }>("select entry from machines where name = $name and gone_at is null")
        .get({ name });
      return row ? JSON.parse(row.entry) : null;
    },
    addMachine(e: MachineEntry): void {
      db.query(
        "insert into machines (name, account, price, made_at, entry) values ($name, $account, $price, $madeAt, $entry)",
      ).run({ name: e.name, account: e.account, price: e.price, madeAt: e.madeAt, entry: JSON.stringify(e) });
    },
    /** One that is known again, after it was taken for gone. */
    reviveMachine(e: MachineEntry): void {
      db.query(
        `insert into machines (name, account, price, made_at, entry) values ($name, $account, $price, $madeAt, $entry)
         on conflict (name) do update set gone_at = null, why = null, account = $account, price = $price, entry = $entry`,
      ).run({ name: e.name, account: e.account, price: e.price, madeAt: e.madeAt, entry: JSON.stringify(e) });
    },
    changeMachine: (name: string, c: Partial<MachineEntry>): void => change<MachineEntry>("machines", name, c),
    /** One that never got an id was never seen in the cloud, so it cost nothing. */
    dropMachine(name: string, why: string, at = Date.now()): void {
      db.query(
        `update machines set gone_at = min($at, coalesce(json_extract(entry, '$.paidUntil'), $at)), why = $why,
         price = case when json_extract(entry, '$.id') is null then 0 else price end
         where name = $name and gone_at is null`,
      ).run({ at, why, name });
    },

    images(account?: string): ImageEntry[] {
      const all = entries<ImageEntry>(db.query<Row, []>("select entry from images order by name").all());
      return account === undefined ? all : all.filter((i) => i.account === account);
    },
    addImage(e: ImageEntry): void {
      db.query("insert into images (name, account, entry) values ($name, $account, $entry)").run({
        name: e.name,
        account: e.account,
        entry: JSON.stringify(e),
      });
    },
    changeImage: (name: string, c: Partial<ImageEntry>): void => change<ImageEntry>("images", name, c),
    dropImage(name: string, goneAt = Date.now()): void {
      const i = this.images().find((x) => x.name === name);
      const add = "insert into goneImages (account, madeAt, goneAt, bytes) values ($account, $madeAt, $goneAt, $bytes)";
      db.transaction(() => {
        const { changes } = db.query("delete from images where name = $name").run({ name });
        if (changes > 0 && i?.state === "ready")
          db.query(add).run({ account: i.account, madeAt: i.madeAt, goneAt, bytes: i.bytes });
      }).immediate();
    },

    /** Files that heatpipe brought back and nobody has touched since: the next command's version may replace them. */
    /** A file that comes back is written all the same if this can't be noted: the next one then lies beside it. */
    wrote: {
      isOurs(file: string, s: { size: number; mtimeMs: number }): boolean {
        const ask = "select 1 from wrote where path = $file and size = $size and mtimeMs = $mtimeMs";
        return db.query(ask).get({ file, size: s.size, mtimeMs: s.mtimeMs }) !== null;
      },
      add(file: string, s: { size: number; mtimeMs: number }, at = Date.now()): void {
        try {
          db.query("delete from wrote where at < $old").run({ old: at - 90 * 24 * 3_600_000 });
          db.query("insert or replace into wrote (path, size, mtimeMs, at) values ($file, $size, $mtimeMs, $at)").run({
            ...{ file, size: s.size, mtimeMs: s.mtimeMs, at },
          });
        } catch {}
      },
    },

    startRun({ id, machine, project, command, pid, pidStart, at, ...r }: NewRun): void {
      const { rule = null, key = null, because = null, reason = null, cpus = null, seat = null } = r;
      const { root = null, folder = null, branch = null } = r;
      // (it is told again after a lost connection, and began when it was told first)
      db.query(
        `insert into runs (id, machine, project, command, pid, pidStart, at, rule, key, because, reason, cpus, seat, root, folder, branch)
         values ($id, $machine, $project, $command, $pid, $pidStart, $at, $rule, $key, $because, $reason, $cpus, $seat,
           $root, $folder, $branch)
         on conflict (id) do update set machine = $machine, pid = $pid, pidStart = $pidStart, endedAt = null, code = null`,
      ).run({
        ...{ id, machine, project, command, pid, pidStart, at, rule, key, because, reason, cpus, seat },
        ...{ root, folder, branch },
      });
    },
    /** A heavy command that ran on the laptop. Noted when it is over, so it is never among the runs that are going. */
    ranHere(
      r: Pick<RunRow, "project" | "command" | "at"> &
        Record<"rule" | "key" | "because" | "reason", string> & { endedAt: number; code: number } & Partial<Where>,
    ): void {
      const { root = null, folder = null, branch = null } = r;
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      db.query(
        `insert into runs (id, machine, project, command, pid, pidStart, at, endedAt, code, rule, key, because, reason, root, folder, branch)
         values ($id, '${HERE}', $project, $command, 0, '', $at, $endedAt, $code, $rule, $key, $because, $reason, $root, $folder,
           $branch)`,
      ).run({ id, ...r, root, folder, branch });
    },
    /** In ms: what this very command takes for sure, as the longest of its last three that went well. Those on the laptop count, or,
     * while there are none, those on a machine, which takes longer for small ones. One that failed may not have done anything. */
    steady(project: string, key: string): number | null {
      const last = (where: string) =>
        db
          .query<{ ms: number }, { project: string; key: string; here: string }>(
            `select endedAt - at as ms from runs where project = $project and key = $key and code = 0 and endedAt is not null
             and machine ${where} $here order by at desc limit 3`,
          )
          .all({ project, key, here: HERE })
          .map((r) => r.ms);
      const all = [last("="), last("<>")].find((ms) => ms.length > 0);
      return all ? Math.max(...all) : null;
    },
    /** What a command would take here, going by those that came to their own end: on the laptop, or on a machine where it has run
     * nowhere else. Small ones take longer there. */
    guess(project: string, m: { key: string; rule: string }): Guess | null {
      const done = `project = $project and ${ITS_OWN_END}`;
      const last = (what: "key" | "rule", n: number, where: string) =>
        db
          .query<{ ms: number }, { project: string; value: string; here: string }>(
            `select endedAt - at as ms from runs where ${done} and ${what} = $value and machine ${where} $here
             order by at desc limit ${n}`,
          )
          .all({ project, value: m[what], here: HERE })
          .map((r) => r.ms);
      const [same] = [...last("key", 1, "="), ...last("key", 1, "<>")];
      if (same !== undefined) return { ms: same, of: "same" };
      const kind = [last("rule", 20, "="), last("rule", 20, "<>")].find((ms) => ms.length >= KIND);
      return kind ? { ms: usual(kind), of: "kind" } : null;
    },
    /** What a command needs on a machine: by its own last runs there, or what is usual for its kind. One that was killed, as for lack of
     * memory, needs that much at least. How long it takes is told by the laptop too while no machine has done it. */
    needs(project: string, m: { key: string; rule: string | null }): Needs {
      type Used = { cpuMs: number | null; ram: number | null; ms: number; code: number; seat: number | null };
      const last = (what: "key" | "rule", n: number, where: string): Used[] =>
        db
          .query<Used, { project: string; value: string | null; here: string }>(
            `select cpuMs, ram, endedAt - at as ms, code, coalesce(cpus, seat,
               (select json_extract(entry, '$.cpus') from machines where name = machine)) as seat
             from runs where project = $project and ${what} = $value
             and machine ${where} $here and (${ITS_OWN_END} or (code = 137 and endedAt is not null)) order by at desc limit ${n}`,
          )
          .all({ project, value: m[what], here: HERE });
      const [there, here] = [last("key", 10, "<>"), last("key", 5, "=")];
      const [thereAll, hereAll] = [last("rule", 20, "<>"), last("rule", 20, "=")];
      // (a machine that didn't say the one didn't say the other. With the time alone it was over before anybody looked)
      const said = (all: Used[]) => all.filter((r) => r.cpuMs !== null);
      const lengths = (all: Used[]) => all.filter((r) => r.code !== 137).map((r) => r.ms);
      const cores = (r: Used) => r.cpuMs! / Math.max(r.ms, 1);
      const ram = (r: Used) => r.ram ?? 0;
      const same = said(there);
      const kind = said(thereAll).length >= KIND ? said(thereAll) : null;
      const isKnown = same.length > 0;
      // On a crowded machine a run gets fewer cores than it could use and takes longer, though it has its memory. So the cores go by the most
      // of ten runs, and the length by the middle one of five: a few that had to share don't make a large command look like a small one.
      const own = [there, here].map(lengths).find((ms) => ms.length > 0);
      const others = [thereAll, hereAll].map(lengths).find((ms) => ms.length >= KIND);
      const three = lengths(same).slice(0, 3);
      const most = (all: number[]) => (isKnown ? Math.max(...all) : usual(all));
      const from = isKnown ? same : (kind ?? []);
      // What each would have had with the CPUs that the last one had.
      const takesAll = from.length > 0 && most(from.map((r) => (r.seat ? cores(r) / r.seat : 0))) > ALL;
      const seat = takesAll ? from.find((r) => r.seat)!.seat! : null;
      const as = (r: Used) => (seat && r.seat ? seat / r.seat : 1);
      return {
        cores: from.length > 0 ? most(from.map((r) => cores(r) * as(r))) : null,
        ram: from.length > 0 ? most((isKnown ? from.slice(0, 3) : from).map((r) => ram(r) * as(r))) : null,
        ms: own ? middle(own.slice(0, 5)) : others ? usual(others) : null,
        longest: three.length === 3 ? Math.max(...three) : null,
        ...{ isKnown, seat },
      };
    },
    /** Switched on or off for the whole laptop. While it is off, nothing is noted of heavy commands. */
    routingIs(isOn: boolean, at = Date.now()): void {
      db.query("insert into routing (at, isOn) values ($at, $isOn)").run({ at, isOn: isOn ? 1 : 0 });
    },
    routing: (): { at: number; isOn: boolean }[] =>
      db
        .query<{ at: number; isOn: number }, []>("select at, isOn from routing order by at")
        .all()
        .map((r) => ({ at: r.at, isOn: r.isOn === 1 })),
    endRun(id: string, r: { code: number | null; at: number; cpuMs?: number; ram?: number }): void {
      const { code, at, cpuMs = null, ram = null } = r;
      db.query(
        "update runs set code = $code, endedAt = $at, cpuMs = $cpuMs, ram = $ram where id = $id and endedAt is null",
      ).run({ id, code, at, cpuMs: cpuMs && Math.round(cpuMs), ram });
    },
    openRuns(machine?: string): RunRow[] {
      const all = db.query<RunRow, []>("select * from runs where endedAt is null order by at, id").all();
      return (machine === undefined ? all : all.filter((r) => r.machine === machine)).map((r) => ({ ...r }));
    },
    run(id: string): RunRow | null {
      const row = db.query<RunRow, { id: string }>("select * from runs where id = $id").get({ id });
      return row && { ...row };
    },
    lastRuns(n: number): RunRow[] {
      const rows = db.query<RunRow, { n: number }>("select * from runs order by at desc, id desc limit $n").all({ n });
      return rows.map((r) => ({ ...r }));
    },

    /** The minutes a machine says it has had. They are told apart by when they were, as the laptop's clock has it, give or take
     * what the word took to get here: a machine that was started again counts them from nought. */
    addMinutes(machine: string, load: Load, now: number): void {
      const { minute } = times();
      const newest = load.minutes.at(-1);
      const add = db.query(
        `insert into minutes (machine, at, cores, most, ram) select $machine, $at, $cores, $most, $ram
         where not exists (select 1 from minutes where machine = $machine and at > $at - $half and at < $at + $half)`,
      );
      db.transaction(() => {
        for (const { n, cores, most, ram } of load.minutes) {
          const at = Math.round(now - load.minutesAgo - (newest!.n - n + 1) * minute);
          add.run({ machine, at, cores, most, ram, half: minute / 2 });
        }
      }).immediate();
    },
    /** Everything that touches the time from `since` on, the oldest first. A machine that never got an id never was. */
    past(since: number): Past {
      const machines = db
        .query<Row & { price: number; gone_at: number | null; why: string | null }, { since: number }>(
          `select entry, price, gone_at, why from machines
           where (gone_at is null or gone_at > $since) and json_extract(entry, '$.id') is not null order by made_at, name`,
        )
        .all({ since })
        .map(({ entry, price, gone_at, why }): PastMachine => {
          const e = JSON.parse(entry) as MachineEntry;
          const { name, account, size, madeAt, readyAt = null, from = null, cpus = null, memory = null } = e;
          return { name, account, size, price, madeAt, readyAt, goneAt: gone_at, why, from, cpus, memory };
        });
      const runs = db
        .query<RunRow, { since: number }>(
          "select * from runs where at >= $since or endedAt is null or endedAt > $since order by at, id",
        )
        .all({ since });
      const minutes = db
        .query<MinuteRow, { since: number }>("select * from minutes where at >= $since order by at, machine")
        .all({ since });
      const gone = db
        .query<PastImage, { since: number }>(
          "select account, madeAt, goneAt, bytes from goneImages where goneAt > $since",
        )
        .all({ since });
      const there = this.images().filter((i) => i.state === "ready");
      const images = [...gone.map((i) => ({ ...i })), ...there.map(({ account, madeAt, bytes }) => ({ account, madeAt, goneAt: null, bytes }))]; // biome-ignore format: a line
      return {
        ...{ machines, runs: runs.map((r) => ({ ...r })), minutes: minutes.map((m) => ({ ...m })) },
        ...{ routing: this.routing(), images: images.toSorted((a, b) => a.madeAt - b.madeAt) },
      };
    },

    /** An account's settings as they were when they were last used. Its machines are looked after by them when the configuration
     * can't be read, or doesn't have the account any more. */
    account(name: string): CloudAccount | null {
      const row = db
        .query<{ settings: string }, { name: string }>("select settings from accounts where name = $name")
        .get({ name });
      return row && JSON.parse(row.settings);
    },
    keepAccount(a: CloudAccount): void {
      db.query("insert or replace into accounts (name, settings) values ($name, $settings)").run({
        ...{ name: a.name, settings: JSON.stringify(a) },
      });
    },

    wasSaid: (what: string): boolean => db.query("select 1 from said where what = $what").get({ what }) !== null,
    /** The team in the cloud that an account's token was for. */
    team(account: string): { id: string; name: string } | null {
      const row = db
        .query<{ id: string; name: string }, { account: string }>("select id, name from teams where account = $account")
        .get({ account });
      return row && { ...row };
    },
    setTeam: (account: string, t: { id: string; name: string }): void =>
      void db
        .query("insert or replace into teams (account, id, name) values ($account, $id, $name)")
        .run({ account, ...t }),

    /** An account's watcher: where it is, and how it was when it was last asked. `ok` is null until it could be. */
    /** heatpipe's container on a machine of somebody's own. */
    box(account: string): Box | null {
      const row = db.query("select box from boxes where account = $account").get({ account }) as { box: string } | null;
      return row && JSON.parse(row.box);
    },
    setBox(account: string, box: Box | null): void {
      if (box)
        db.query("insert or replace into boxes values ($account, $box)").run({ account, box: JSON.stringify(box) });
      else db.query("delete from boxes where account = $account").run({ account });
    },
    watcher(account: string): WatcherRow | null {
      const row = db
        .query<{ url: string; ok: number | null; message: string | null; askedAt: number }, { account: string }>(
          "select url, ok, message, askedAt from watchers where account = $account",
        )
        .get({ account });
      return row && { ...row, ok: row.ok === null ? null : row.ok === 1 };
    },
    setWatcher(account: string, w: WatcherRow | null): void {
      db.query("delete from watchers where account = $account").run({ account });
      if (w)
        db.query(
          "insert into watchers (account, url, ok, message, askedAt) values ($account, $url, $ok, $message, $askedAt)",
        ).run({ account, ...w, ok: w.ok === null ? null : Number(w.ok) });
    },

    /** True the first time for this text, whichever process asks. */
    sayOnce: (what: string): boolean =>
      db.query("insert or ignore into said (what) values ($what)").run({ what }).changes > 0,
    /** The folders a project was run in, the last one first: its own heatpipe.toml is there, if it has one. More than one, because the
     * last may have been a worktree that is gone by now. */
    ranIn(project: string, { root, origin }: Place, at = Date.now()): void {
      const last = db
        .query<Place, { project: string }>(
          "select root, origin from places where project = $project order by at desc limit 1",
        )
        .get({ project });
      if (last?.root === root && last.origin === origin) return; // (as nearly always, and a write takes a moment)
      const older = "select root from places where project = $project order by at desc limit -1 offset 10";
      db.transaction(() => {
        // (the same folder under another key: its remote or its name has changed)
        db.query("delete from places where root = $root").run({ root });
        db.query("insert into places (project, root, origin, at) values ($project, $root, $origin, $at)").run({
          ...{ project, root, origin, at },
        });
        db.query(`delete from places where project = $project and root in (${older})`).run({ project });
      }).immediate();
    },
    projectPlaces(): Map<string, Place[]> {
      const rows = db
        .query<Place & { project: string }, []>("select project, root, origin from places order by project, at desc")
        .all();
      const all = Map.groupBy(rows, (r) => r.project);
      return new Map([...all].map(([key, list]) => [key, list.map(({ root, origin }) => ({ root, origin }))]));
    },
    /** Bases that couldn't be built, and when. When main or the configuration changes it is another base. */
    broken: (): BrokenRow[] =>
      db
        .query<BrokenRow, []>("select * from broken order by project")
        .all()
        .map((r) => ({ ...r })),
    /** Whether it isn't worth trying at the moment. An hour later it is: what was wrong may have been the network. */
    isBroken(project: string, base: string, now = Date.now()): boolean {
      return this.broken().some((b) => b.project === project && b.base === base && Math.abs(now - b.at) < RETRY);
    },
    baseBroke: (project: string, base: string, error: string, at = Date.now()): void =>
      void db
        .query("insert or replace into broken (project, base, error, at) values ($project, $base, $error, $at)")
        .run({ project, base, error, at }),
    baseWorked: (project: string): void =>
      void db.query("delete from broken where project = $project").run({ project }),

    /** Why a machine of ours is no more, and when it was last heard. */
    gone(name: string): { why: string; heardAt: number | null; at: number } | null {
      const row = db
        .query<Row & { why: string; gone_at: number }, { name: string }>(
          "select why, entry, gone_at from machines where name = $name and gone_at is not null",
        )
        .get({ name });
      const heardAt = row && ((JSON.parse(row.entry) as MachineEntry).heard?.at ?? null);
      return row && { why: row.why, heardAt, at: row.gone_at };
    },

    /** The one daemon, or the last there was. */
    daemon: (): { pid: number; start: string } | null =>
      db.query<{ pid: number; start: string }, []>("select pid, start from daemon").get(),
    /** True if there is no other, as `isAlive` tells, and from now on it is this one. */
    becomeDaemon(me: { pid: number; start: string }, isAlive: (d: { pid: number; start: string }) => boolean): boolean {
      return db
        .transaction(() => {
          const other = this.daemon();
          if (other && isAlive(other)) return false;
          db.query("insert or replace into daemon (one, pid, start) values (1, $pid, $start)").run(me);
          return true;
        })
        .immediate();
    },

    /** Dollars in the calendar month of `now`, by the laptop's own time zone. */
    spent(account: string, now: number): number {
      const day = new Date(now);
      const from = new Date(day.getFullYear(), day.getMonth(), 1).getTime();
      const until = Math.min(now, new Date(day.getFullYear(), day.getMonth() + 1, 1).getTime());
      const rows = db
        .query<{ price: number; made_at: number; gone_at: number | null }, { account: string; from: number }>(
          "select price, made_at, gone_at from machines where account = $account and (gone_at is null or gone_at > $from)",
        )
        .all({ account, from });
      let dollars = 0;
      for (const r of rows) {
        const end = Math.max(r.gone_at ?? now, r.made_at + LEAST);
        const time = Math.min(end, Math.max(until, r.made_at + LEAST)) - Math.max(r.made_at, from);
        if (r.made_at <= now) dollars += (Math.max(time, 0) / 3_600_000) * r.price;
      }
      const gone = db
        .query<PastImage, { account: string; from: number }>(
          "select account, madeAt, goneAt, bytes from goneImages where account = $account and goneAt > $from",
        )
        .all({ account, from });
      const there = this.images(account).filter((i) => i.state === "ready");
      for (const i of [...gone, ...there.map((i) => ({ ...i, goneAt: null }))]) {
        const time = Math.min(i.goneAt ?? until, until) - Math.max(i.madeAt, from);
        dollars += (Math.max(time, 0) / MONTH) * (i.bytes / 1e9) * IMAGE_PRICE;
      }
      return dollars;
    },
  };
}
