import { expect, test } from "bun:test";
import { makeLoad, timesOutOfMemory } from "../src/machine/load.ts";

/** A machine whose files say what a test wants, and whose time passes when it says so. */
function machine(o: { up?: number; cores?: number } = {}) {
  let up = o.up ?? 1000;
  const cores = Array.from({ length: o.cores ?? 1 }, () => ({ busy: 100, idle: 100, wait: 0 }));
  const files = new Map<string, string>();
  const memory = (total: number, free: number) =>
    files.set("/proc/meminfo", `MemTotal: ${total} kB\nMemFree: 1 kB\nMemAvailable: ${free} kB\nBuffers: 5 kB\n`);
  const write = () => {
    const line = (name: string, c: (typeof cores)[number]) => `${name} ${c.busy} 0 0 ${c.idle} ${c.wait} 0 0 0 0 0`;
    const all = cores.reduce((a, c) => ({ busy: a.busy + c.busy, idle: a.idle + c.idle, wait: a.wait + c.wait }));
    files.set("/proc/stat", [line("cpu ", all), ...cores.map((c, i) => line(`cpu${i}`, c)), "intr 5", ""].join("\n"));
    files.set("/proc/uptime", `${up.toFixed(2)} 5.00\n`);
  };
  memory(1000, 400);
  write();
  return {
    ...{ files, cores, memory },
    load: () => makeLoad({ read: (f) => files.get(f) ?? null }, () => up * 1000),
    /** So many seconds go by, with each core this busy, from 0 to 1. */
    pass(seconds: number, ...busy: number[]) {
      up += seconds;
      for (const [i, c] of cores.entries()) {
        c.busy += Math.round(100 * seconds * (busy[i] ?? 0));
        c.idle += Math.round(100 * seconds * (1 - (busy[i] ?? 0)));
      }
      write();
    },
    /** What a run used up to now, its processes with the pages they have, and its threads with where they are. */
    run(usec: number, processes: Record<number, [resident: number, shared: number]>, threads: [string, number][] = []) {
      files.set("/cg/cpu.stat", `usage_usec ${usec}\nuser_usec 1\nsystem_usec 1\n`);
      files.set(
        "/cg/cgroup.procs",
        Object.keys(processes)
          .map((p) => `${p}\n`)
          .join(""),
      );
      for (const [pid, [resident, shared]] of Object.entries(processes))
        files.set(`/proc/${pid}/statm`, `99999 ${resident} ${shared} 5 0 7 0\n`);
      files.set("/cg/cgroup.threads", threads.map((_, i) => `${7000 + i}\n`).join(""));
      for (const [i, [state, core]] of threads.entries()) {
        // (a program can have spaces and brackets in its name)
        const rest = [state, ...Array(35).fill(1), core, 0, 0];
        files.set(`/proc/${7000 + i}/stat`, `${7000 + i} (a) b (c) ${rest.join(" ")}\n`);
      }
    },
  };
}

test("a core's share is what it did since the last look", () => {
  const m = machine({ cores: 2 });
  m.files.set("/proc/stat", "cpu 200 0 0 200\ncpu0 100 0 0 100\ncpu1 100 0 0 100\n");
  const load = m.load();
  load.tick();
  expect(load.machine()).toBeUndefined();
  m.pass(1);
  m.files.set("/proc/stat", "cpu 250 0 0 350\ncpu0 150 0 0 150\ncpu1 100 0 0 200\n");
  load.tick();
  expect(load.machine()!.cores).toEqual([0.5, 0]);
});

test("a core that waits for the disk is idle", () => {
  const m = machine();
  const load = m.load();
  load.tick();
  m.cores[0]!.wait += 75;
  m.pass(0.25, 1);
  load.tick();
  expect(load.machine()!.cores).toEqual([0.25]);
});

test("memory in use is what isn't available", () => {
  const m = machine();
  const load = m.load();
  load.tick();
  m.pass(1);
  load.tick();
  expect(load.machine()).toMatchObject({ ram: 614_400, ramOf: 1_024_000 });
});

test("the last 150 s come in steps of 5, the newest last", () => {
  const m = machine({ up: 1000, cores: 2 });
  const load = m.load();
  for (let i = 0; i < 200; i++) {
    load.tick();
    m.pass(1, i < 190 ? 0.5 : 1, i < 190 ? 0 : 1);
  }
  load.tick();
  const { recent } = load.machine()!;
  expect(recent.length).toBe(30);
  expect(recent[0]).toEqual([0.5, 614_400]);
  expect(recent.at(-1)).toEqual([2, 614_400]);
});

test("a minute keeps its average and its most, by the machine's own count", () => {
  const m = machine({ up: 119, cores: 2 });
  const load = m.load();
  load.tick();
  for (let up = 120; up <= 181; up++) {
    if (up === 150) m.memory(1000, 100);
    if (up === 151) m.memory(1000, 400);
    m.pass(1, up <= 149 ? 1 : 0, up === 130 ? 1 : 0);
    load.tick();
  }
  const { minutes, minutesAgo } = load.machine()!;
  expect(minutes).toEqual([{ n: 2, cores: expect.any(Number), most: 2, ram: 921_600 }]);
  expect(minutes[0]!.cores).toBeCloseTo(31 / 60, 1);
  expect(minutesAgo).toBe(1000);
  // The runner is started again: its first minute isn't a whole one, and the next has the number it would have had.
  const next = m.load();
  for (let up = 182; up <= 301; up++) {
    next.tick();
    m.pass(1);
  }
  next.tick();
  expect(next.machine()!.minutes.map((x) => x.n)).toEqual([4]);
  expect(next.machine()!.minutesAgo).toBe(1000);
});

test("minutes are kept for an hour", () => {
  const m = machine({ up: 0 });
  const load = m.load();
  for (let i = 0; i < 70 * 60; i += 10) {
    load.tick();
    m.pass(10);
  }
  load.tick();
  const { minutes } = load.machine()!;
  expect([minutes.length, minutes.at(-1)!.n]).toEqual([60, 69]);
});

test("a run's cores, memory and places", () => {
  const m = machine({ cores: 4 });
  const load = m.load();
  m.run(1_000_000, { 11: [500, 100] });
  load.follow("a", "/cg");
  load.tick();
  m.pass(1);
  m.run(3_500_000, { 11: [500, 100], 12: [50, 50], 13: [1000, 200] }, [
    ["R", 3],
    ["S", 1],
    ["R", 0],
    ["R", 3],
  ]);
  load.tick();
  expect(load.run("a")).toEqual({ cores: 2.5, ram: 1200 * 4096, recent: [2.5], on: [0, 3] });
  expect(load.run("b")).toBeUndefined();
});

test("a run that has ended gives all it used, and the most memory it had", () => {
  const m = machine();
  const load = m.load();
  m.run(0, { 11: [100, 0] });
  load.follow("a", "/cg");
  for (const [usec, pages] of [
    [500_000, 900],
    [700_000, 200],
  ] as const) {
    m.pass(1);
    m.run(usec, { 11: [pages, 0] });
    load.tick();
  }
  m.run(1_234_567, {});
  expect(load.end("a")).toEqual({ cpuMs: 1235, ram: 900 * 4096 });
  expect(load.end("a")).toBeNull();
  expect(load.run("a")).toBeUndefined();
});

test("one without a cgroup gives null", () => {
  const load = machine().load();
  load.tick();
  expect(load.end("a")).toBeNull();
  load.follow("b", "/nowhere");
  load.tick();
  expect(load.run("b")).toBeUndefined();
  expect(load.end("b")).toBeNull();
});

test("a process that goes while it is read is left out", () => {
  const m = machine();
  const load = m.load();
  m.run(0, {});
  load.follow("a", "/cg");
  m.pass(1);
  m.run(100_000, { 11: [100, 0], 12: [300, 0] }, [
    ["R", 0],
    ["R", 0],
  ]);
  m.files.delete("/proc/12/statm");
  m.files.delete("/proc/7000/stat");
  load.tick();
  expect(load.run("a")).toEqual({ cores: 0.1, ram: 100 * 4096, recent: [0.1], on: [0] });
});

test("a machine that doesn't say how busy it is has no load, and no NaN", () => {
  const m = machine();
  const load = m.load();
  load.tick();
  load.tick(); // (twice in the same moment)
  expect(load.machine()?.cores ?? [0]).toEqual([0]);
  m.files.clear();
  const none = m.load();
  none.tick();
  none.tick();
  expect(none.machine()).toBeUndefined();
});

test("in a container it goes by what that may use, not by what the whole machine has", () => {
  const m = machine({ cores: 4 });
  m.memory(64_000_000, 60_000_000);
  m.files.set("/sys/fs/cgroup/memory.max", `${4 * 1024 ** 3}\n`);
  m.files.set("/sys/fs/cgroup/memory.current", `${1024 ** 3}\n`);
  // (what it read from files the kernel gives back at once, as on a whole machine)
  m.files.set("/sys/fs/cgroup/memory.stat", `anon 5\ninactive_file ${256 * 1024 ** 2}\nactive_file 7\n`);
  m.files.set("/sys/fs/cgroup/cpuset.cpus.effective", "0-1,3\n");
  const load = m.load();
  load.tick();
  m.pass(1, 1, 0, 1, 0.5);
  load.tick();
  expect(load.machine()).toMatchObject({ cores: [1, 0, 0.5], ram: 768 * 1024 ** 2, ramOf: 4 * 1024 ** 3 });
});

test("a container without a limit has what the machine has", () => {
  const m = machine({ cores: 2 });
  m.files.set("/sys/fs/cgroup/memory.max", "max\n");
  m.files.set("/sys/fs/cgroup/memory.current", "5\n");
  m.files.set("/sys/fs/cgroup/cpuset.cpus.effective", "0-1\n");
  const load = m.load();
  load.tick();
  m.pass(1);
  load.tick();
  expect(load.machine()).toMatchObject({ cores: [0, 0], ram: 600 * 1024, ramOf: 1000 * 1024 });
});

test("how often memory ran out is the container's count, or else the machine's", () => {
  const files = new Map([["/proc/vmstat", "oom_kill_x 9\noom_kill 3\n"]]);
  const read = { read: (f: string) => files.get(f) ?? null };
  expect(timesOutOfMemory(read)).toBe(3);
  files.set("/sys/fs/cgroup/memory.events", "low 0\noom 5\noom_kill 2\noom_group_kill 0\n");
  expect(timesOutOfMemory(read)).toBe(2);
  files.clear();
  expect(timesOutOfMemory(read)).toBe(0);
});

test("when the kernel ends a program for lack of memory, the run with the most of it is meant, and no other", () => {
  const m = machine();
  m.memory(4_000_000, 3_000_000);
  m.files.set("/sys/fs/cgroup/memory.max", "1000000000\n");
  m.files.set("/sys/fs/cgroup/memory.current", "760000000\n");
  const kills = (n: number) => m.files.set("/sys/fs/cgroup/memory.events", `low 0\noom 9\noom_kill ${n}\n`);
  kills(3); // (from before)
  const pages = (id: string, mb: number) => {
    m.files.set(`/${id}/cpu.stat`, "usage_usec 0\n");
    m.files.set(`/${id}/cgroup.procs`, `${id.length}\n`);
    m.files.set(`/proc/${id.length}/statm`, `9 ${Math.round((mb * 1e6) / 4096)} 0 5 0 7 0\n`);
  };
  const load = m.load();
  const [greedy, quiet, late] = ["a", "bb", "ccc"] as const;
  for (const [id, mb] of [
    [greedy, 600],
    [quiet, 100],
    [late, 50],
  ] as const) {
    pages(id, mb);
    load.follow(id, `/${id}`);
  }
  load.tick();
  m.pass(1);
  load.tick();
  kills(4);
  pages(greedy, 10); // (its large program is gone, and the rest goes on)
  m.pass(1);
  load.tick();
  m.pass(1);
  load.tick();
  expect([load.ranOut(quiet, 1), load.ranOut(late, 0)]).toEqual([null, null]);
  // It had what the others hadn't, at that moment, more or less.
  expect(load.ranOut(greedy, 1)! / 1e6).toBeCloseTo(0.9 * 850, 0);
  expect(load.ranOut(greedy, 0)).toBeNull(); // (it dealt with it, so there is nothing to explain)
  // One that takes everything within a second is gone before anybody looked: it is the one that ends right then.
  kills(5);
  expect(load.ranOut(late, 137)! / 1e6).toBeGreaterThan(600);
  m.pass(1);
  load.tick();
  expect(load.ranOut(quiet, 1)).toBeNull();
});

test("in a container on somebody's machine it says what else goes on there, and nowhere else", () => {
  const cg = "/sys/fs/cgroup";
  const m = machine({ cores: 8 });
  m.memory(32_000_000, 20_000_000);
  m.files.set(`${cg}/cpuset.cpus.effective`, "0-3\n");
  m.files.set(`${cg}/memory.max`, "8000000000\n");
  m.files.set(`${cg}/memory.current`, "1000000000\n");
  let own = 0;
  /** Seconds go by in which the container had so many cores, and all of them were this busy. */
  const pass = (seconds: number, its: number, ...busy: number[]) => {
    own += its * seconds * 1e6;
    m.files.set(`${cg}/cpu.stat`, `usage_usec ${own}\nuser_usec 1\n`);
    m.pass(seconds, ...busy);
  };
  const look = (n: number, its: number, ...busy: number[]) => {
    const load = m.load();
    pass(1, 0);
    load.tick();
    for (let i = 0; i < n; i++) {
      pass(1, its, ...busy);
      load.tick();
    }
    return load.machine()!;
  };
  expect(look(3, 1, 1, 1, 0, 0, 1).whole).toBeUndefined(); // (one that heatpipe made has nobody else on it)
  m.files.set("/etc/heatpipe/box", "");
  // Three cores are busy on the whole machine, and one of that is heatpipe's.
  const { whole, cores, ramOf } = look(3, 1, 1, 1, 0, 0, 1);
  expect(whole).toEqual({ cpus: 8, others: 2, ramFree: 20_000_000 * 1024 });
  expect([cores.length, ramOf]).toEqual([4, 8e9]);
  // One second says little: it is what the last half a minute had.
  const load = m.load();
  load.tick();
  for (let i = 0; i < 40; i++) {
    pass(1, 0, ...(i < 39 ? [0] : [1, 1, 1, 1, 1, 1, 1, 1]));
    load.tick();
  }
  const { others } = load.machine()!.whole!;
  expect(others).toBeGreaterThan(0.2);
  expect(others).toBeLessThan(0.5);
  // The container can't have had more than there was. What the two are read apart may say so for a moment.
  expect(look(2, 3, 1).whole!.others).toBe(0);
});
