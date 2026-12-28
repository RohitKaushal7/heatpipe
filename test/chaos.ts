import net from "node:net";
import path from "node:path";
import { tempDir } from "./fixtures.ts";

/** The same numbers for the same seed. */
export function randomFrom(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A socket that leads to `target` and breaks after a random number of bytes, in the middle of whatever is on its way. */
export async function chaosProxy(target: string, o: { seed: number; everyBytes: [number, number] }) {
  const random = randomFrom(o.seed);
  const [least, most] = o.everyBytes;
  const open = new Set<() => void>();
  const proxy = { socket: path.join(await tempDir(), "p"), cuts: 0, opened: 0, cut, stop };
  function cut() {
    for (const end of open) end();
  }
  const server = net.createServer({ allowHalfOpen: true }, (near) => {
    proxy.opened++;
    const far = net.connect({ path: target, allowHalfOpen: true });
    let left = Math.floor(least + random() * (most - least));
    const end = () => {
      if (!open.delete(end)) return;
      proxy.cuts++;
      near.destroy();
      far.destroy();
    };
    open.add(end);
    for (const [from, to] of [
      [near, far],
      [far, near],
    ] as const) {
      from.on("error", () => {});
      from.on("data", (b: Buffer) => {
        const some = b.subarray(0, left);
        left -= some.length;
        if (!to.write(some)) {
          from.pause();
          to.once("drain", () => from.resume());
        }
        if (left <= 0) end();
      });
      from.on("end", () => to.end());
      from.on("close", () => {
        open.delete(end); // (it ended by itself)
        to.destroySoon();
      });
    }
  });
  await new Promise<void>((done) => server.listen(proxy.socket, done));
  function stop() {
    cut();
    server.close();
  }
  return proxy;
}
