import { afterEach, expect, test } from "bun:test";
import { readdir, stat } from "node:fs/promises";
import { type Journal, openJournal as open } from "../src/machine/journal.ts";
import { FrameReader, type ToLaptop } from "../src/shared/protocol.ts";
import { tempDir } from "./fixtures.ts";

const opened: Journal[] = [];
const openJournal: typeof open = (dir, o) => {
  const j = open(dir, o);
  opened.push(j);
  return j;
};
afterEach(async () => {
  for (const j of opened.splice(0)) await j.close();
});
const out = (n: number): ToLaptop => ({ t: "log", line: `${n}` });
const bytesIn = async (dir: string) => {
  const files = await readdir(dir);
  return (await Promise.all(files.map(async (f) => (await stat(`${dir}/${f}`)).size))).reduce((a, b) => a + b, 0);
};
async function collect(j: Journal, from: number, stop?: AbortSignal): Promise<Buffer> {
  const all: Uint8Array[] = [];
  for await (const c of j.read(from, stop)) all.push(c);
  return Buffer.concat(all);
}

test("read from the end of any frame, it gives exactly the rest", async () => {
  const j = openJournal(await tempDir(), { piece: 20_000 });
  const ends = [0];
  for (let n = 0; n < 500; n++) {
    const body = crypto.getRandomValues(new Uint8Array(Math.floor(Math.random() ** 3 * 3000)));
    await j.add({ t: "out", stream: 1 }, body);
    ends.push(j.size);
  }
  j.end();
  const all = await collect(j, 0);
  expect(all.length).toBe(j.size);
  for (const from of ends) expect(Buffer.compare(await collect(j, from), all.subarray(from))).toBe(0);
});

test("every piece it gives ends with a frame, so that others can be sent in between", async () => {
  const j = openJournal(await tempDir(), { piece: 300_000 });
  void (async () => {
    for (let n = 0; n < 200; n++) {
      await j.add({ t: "out", stream: 1 }, new Uint8Array(Math.floor(Math.random() * 9000)));
      if (n % 20 === 0) await Bun.sleep(1);
    }
    j.end();
  })();
  let frames = 0;
  for await (const chunk of j.read(0)) {
    const reader = new FrameReader();
    frames += reader.push(chunk).length;
    expect(reader.held).toBe(0);
  }
  expect(frames).toBe(200);
});

test("a reader that is there early waits for what comes, and ends with the journal", async () => {
  const j = openJournal(await tempDir());
  const reading = collect(j, 0);
  for (let n = 0; n < 5; n++) {
    await j.add(out(n));
    await Bun.sleep(2);
  }
  j.end();
  const got = new FrameReader<ToLaptop>().push(await reading);
  expect(got.map((f) => f.msg)).toEqual([0, 1, 2, 3, 4].map(out));
});

test("a reader can be sent away while it waits", async () => {
  const j = openJournal(await tempDir());
  await j.add(out(1));
  const stop = new AbortController();
  const reading = collect(j, 0, stop.signal);
  await Bun.sleep(5);
  stop.abort();
  expect((await reading).length).toBe(j.size);
});

test("what has been confirmed is deleted from the disk, what hasn't never is", async () => {
  const dir = await tempDir();
  const j = openJournal(dir, { piece: 10_000 });
  const ends: number[] = [];
  for (let n = 0; n < 100; n++) {
    await j.add({ t: "out", stream: 2 }, new Uint8Array(1000).fill(n));
    ends.push(j.size);
  }
  const all = await collect(j, 0, AbortSignal.timeout(50));
  expect(await bytesIn(dir)).toBe(j.size);
  j.got(ends[70]!);
  j.got(ends[30]!); // (an older word changes nothing)
  await Bun.sleep(20);
  expect(await bytesIn(dir)).toBeLessThan(j.size - ends[70]! + 11_000);
  j.end();
  expect(Buffer.compare(await collect(j, ends[70]!), all.subarray(ends[70]!))).toBe(0);
  expect(await collect(j, 0).catch((e) => e.message)).toContain("no longer available");
});

test("with too much unread the writer waits, and goes on when some is confirmed", async () => {
  const j = openJournal(await tempDir(), { maxUnread: 1_000_000, piece: 100_000 });
  let written = 0;
  const writing = (async () => {
    for (let n = 0; n < 30; n++) {
      await j.add({ t: "out", stream: 1 }, new Uint8Array(100_000));
      written++;
    }
  })();
  await Bun.sleep(50);
  expect(written).toBe(9);
  j.got(j.size);
  await Bun.sleep(50);
  expect(written).toBe(18);
  j.got(j.size);
  j.got(j.size);
  await Bun.sleep(30);
  j.got(j.size);
  await writing;
  expect(written).toBe(30);
});

test("the last word is there although the disk is full", async () => {
  const j = openJournal("/dev/full/journal", { open: async () => fullDisk });
  await expect(j.add({ t: "out", stream: 1 }, new Uint8Array(10))).rejects.toThrow("ENOSPC");
  await j.add({ t: "error", code: "internal", message: "the disk is full" }, undefined, { last: true });
  j.end();
  const [got] = new FrameReader<ToLaptop>().push(await collect(j, 0));
  expect(got!.msg).toEqual({ t: "error", code: "internal", message: "the disk is full" });
});
test("a disk that fills up in the middle of a write: what was whole before stays readable, and the last word follows", async () => {
  const real = await tempDir();
  let room = 2500;
  const { open: openFile } = await import("node:fs/promises");
  const j = openJournal(real, {
    async open(at, flags) {
      const f = await openFile(at, flags);
      return {
        // As the system does it: takes what fits and says how much, and only the next one fails.
        async write(b, offset, length, position) {
          if (room === 0) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          const n = Math.min(room, length);
          room -= n;
          return f.write(b, offset, n, position);
        },
        read: (b, offset, length, position) => f.read(b, offset, length, position),
        close: () => f.close(),
      };
    },
  });
  await j.add({ t: "out", stream: 1 }, new Uint8Array(1000).fill(1));
  await j.add({ t: "out", stream: 1 }, new Uint8Array(1000).fill(2));
  await expect(j.add({ t: "out", stream: 1 }, new Uint8Array(1000).fill(3))).rejects.toThrow("ENOSPC");
  await j.add({ t: "error", code: "disk", message: "full" }, undefined, { last: true });
  j.end();
  const got = new FrameReader<ToLaptop>().push(await collect(j, 0));
  expect(got.map((f) => [f.msg.t, f.body[0]])).toEqual([
    ["out", 1],
    ["out", 2],
    ["error", undefined],
  ]);
});

/** A file on a full disk. */
const fullDisk = {
  write: () => Promise.reject(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })),
  read: () => Promise.reject(new Error("nothing was written")),
  close: async () => {},
};
