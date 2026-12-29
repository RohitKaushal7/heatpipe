import { expect, test } from "bun:test";
import { encode, FrameReader, MAX_BODY, SPEAKS, type ToLaptop } from "../src/shared/protocol.ts";

const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

test("frames survive any chunking", () => {
  const sent = Array.from({ length: 200 }, (_, i) => ({
    msg: { t: "out", stream: i % 2 ? 1 : 2 } as ToLaptop,
    body: bytes(i % 7 === 0 ? 0 : (i * 37) % 3000),
  }));
  const wire = Buffer.concat(sent.map((f) => encode(f.msg, f.body)));
  for (let round = 0; round < 20; round++) {
    const reader = new FrameReader<ToLaptop>();
    const got: { msg: ToLaptop; body: Uint8Array }[] = [];
    for (let at = 0; at < wire.length; ) {
      const n = round === 0 ? 1 : 1 + Math.floor(Math.random() * 5000);
      got.push(...reader.push(wire.subarray(at, at + n)));
      at += n;
    }
    expect(got.map((f) => ({ msg: f.msg, body: Buffer.from(f.body).toString("base64") }))).toEqual(
      sent.map((f) => ({ msg: f.msg, body: Buffer.from(f.body).toString("base64") })),
    );
  }
});

test("a frame keeps its bytes when the chunk it came in is reused", () => {
  const chunk = Buffer.from(encode({ t: "out", stream: 1 }, Buffer.from("hello")));
  const [frame] = new FrameReader<ToLaptop>().push(chunk);
  chunk.fill(0);
  expect(Buffer.from(frame!.body).toString()).toBe("hello");
});

test("a frame that is too large is refused on both sides", () => {
  expect(() => encode({ t: "out", stream: 1 }, new Uint8Array(MAX_BODY + 1))).toThrow("too large");
  const head = Buffer.alloc(8);
  head.writeUInt32BE(10, 0);
  head.writeUInt32BE(MAX_BODY + 1, 4);
  expect(() => new FrameReader().push(head)).toThrow("too large");
});

test("something that isn't a frame is named, not waited on", () => {
  // What a machine says when its shell prints a greeting before the runner starts.
  expect(() => new FrameReader().push(Buffer.from("Welcome to Ubuntu 24.04"))).toThrow("Welcome to Ubuntu");
});

/** Two versions of heatpipe with the same number work together: a command, the daemon and a machine's runner. */
test("what they say to each other is what this number stands for", async () => {
  const files = ["../src/shared/protocol.ts", "../src/laptop/messages.ts"].map((f) => new URL(f, import.meta.url));
  const texts = await Promise.all(files.map((f) => Bun.file(f).text()));
  const said = texts
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ");
  const hash = new Bun.CryptoHasher("sha256").update(said).digest("hex").slice(0, 12);
  // It changed? If the version before can't work with that, raise SPEAKS. A new field that may be missing needs no new number,
  // unless something goes wrong without a word when the other side doesn't know it. Then put the new hash here.
  expect([SPEAKS, hash]).toEqual([4, "52034a25e03b"]);
});
