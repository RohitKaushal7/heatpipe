import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { connectWire, serveWires, type Wire } from "../src/shared/wire.ts";
import { tempDir } from "./fixtures.ts";

type Msg = { t: "n"; n: number };
const socket = async () => path.join(await tempDir(), "s");
/** Both ends of one connection. */
async function pair() {
  const at = await socket();
  const other = Promise.withResolvers<Wire<Msg, Msg>>();
  const server = serveWires<Msg, Msg>(at, other.resolve);
  const near = await connectWire<Msg, Msg>(at);
  return { at, near, far: await other.promise, server };
}

test("frames arrive whole and in order, with the bytes they took", async () => {
  const { near, far, server } = await pair();
  const bodies = Array.from({ length: 300 }, () =>
    crypto.getRandomValues(new Uint8Array(Math.floor(Math.random() ** 4 * 60_000))),
  );
  void (async () => {
    for (const [n, body] of bodies.entries()) await near.send({ t: "n", n }, body);
    near.close();
  })();
  let n = 0;
  for await (const { msg, body, bytes } of far.frames()) {
    expect(msg).toEqual({ t: "n", n });
    expect(Buffer.compare(body, bodies[n]!)).toBe(0);
    expect(bytes).toBe(8 + JSON.stringify(msg).length + body.length);
    n++;
  }
  expect(n).toBe(300);
  server.stop();
});

test("a slow reader holds the writer back, and gets everything", async () => {
  const { near, far, server } = await pair();
  const piece = new Uint8Array(1_000_000).fill(7);
  let sent = 0;
  const writing = (async () => {
    for (let n = 0; n < 100; n++) {
      await near.send({ t: "n", n }, piece);
      sent++;
    }
    near.close();
  })();
  await Bun.sleep(300);
  expect(sent).toBeLessThan(20); // (nobody has read yet)
  let got = 0;
  for await (const { body } of far.frames()) {
    got += body.length;
    if (got % 20_000_000 === 0) await Bun.sleep(20);
  }
  await writing;
  expect(got).toBe(100_000_000);
  server.stop();
});

test("a body larger than one frame may be arrives in one piece", async () => {
  const { near, far, server } = await pair();
  const body = new Uint8Array(70_000_000);
  body[69_999_999] = 9;
  void near.send({ t: "n", n: 1 }, body);
  for await (const got of far.frames()) {
    expect(got.msg).toEqual({ t: "n", n: 1 });
    expect(got.body.length).toBe(70_000_000);
    expect(got.body[69_999_999]).toBe(9);
    break;
  }
  near.close();
  server.stop();
});

test("when one end goes, the other's frames end and what it sends is told as not sent", async () => {
  const { near, far, server } = await pair();
  expect(await near.send({ t: "n", n: 1 })).toBe(true);
  near.close();
  const got: Msg[] = [];
  for await (const { msg } of far.frames()) got.push(msg);
  expect(got).toEqual([{ t: "n", n: 1 }]);
  await far.closed;
  expect(await far.send({ t: "n", n: 2 })).toBe(false);
  server.stop();
});

test("a wire closed while nobody reads is noticed", async () => {
  const { near, far, server } = await pair();
  const start = Date.now();
  near.close();
  await far.closed;
  expect(Date.now() - start).toBeLessThan(1000);
  server.stop();
});

test("closing doesn't wait for what the other side sent and nobody read, and what was sent before still arrives", async () => {
  const { near, far, server } = await pair();
  void far.send({ t: "n", n: 1 }, new Uint8Array(3_000_000));
  await Bun.sleep(20);
  await near.send({ t: "n", n: 2 });
  near.close();
  const start = Date.now();
  await near.closed;
  expect(Date.now() - start).toBeLessThan(500);
  const { value } = await far.frames().next();
  expect(value!.msg).toEqual({ t: "n", n: 2 });
  await far.closed;
  server.stop();
});

test("a stale socket file is replaced, only this user can use the new one, and nobody there is an error", async () => {
  const at = await socket();
  await expect(connectWire(at)).rejects.toThrow();
  const first = serveWires(at, () => {});
  const second = serveWires(at, () => {});
  expect(statSync(at).mode & 0o777).toBe(0o600);
  (await connectWire(at)).close();
  second.stop();
  first.stop();
  expect(existsSync(at)).toBe(false);
});
