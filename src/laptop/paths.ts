export type Rewriter = {
  push(chunk: Uint8Array): Uint8Array;
  /** What was still held back, once there is no more. */
  end(): Uint8Array;
};

/** Letters, digits, _ and -, and any byte of a longer character. */
const inWord = (b: number | undefined) =>
  b !== undefined &&
  ((b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b === 95 || b === 45 || b >= 128);
const DOT = 46;
const SLASH = 47;
const TILDE = 126;

/** Turns the machine's path of a folder into the laptop's in a command's output, so that paths can be clicked and opened.
 * Works on bytes as they pass: only the end of a chunk that may be the start of the path waits for the next one. */
export function pathRewriter(from: string, to: string): Rewriter {
  const path = Buffer.from(from);
  const replacement = Buffer.from(to);
  let held = Buffer.alloc(0);
  let before = Buffer.alloc(0); // the last two bytes already passed on

  const work = (last: boolean): Uint8Array => {
    const out: Uint8Array[] = [];
    const byte = (i: number) => (i >= 0 ? held[i] : before[before.length + i]);
    let done = 0;
    for (let at = held.indexOf(path); at !== -1; at = held.indexOf(path, at + 1)) {
      const after = at + path.length;
      if (!last && (held.length === after || (held[after] === DOT && held.length === after + 1))) {
        out.push(held.subarray(done, at)); // can't tell yet whether the name goes on
        return keep(out, at);
      }
      const longer = inWord(held[after]) || (held[after] === DOT && inWord(held[after + 1]));
      const p = byte(at - 1);
      const inside = inWord(p) || p === DOT || p === TILDE || (p === SLASH && byte(at - 2) !== SLASH);
      if (longer || inside) continue;
      out.push(held.subarray(done, at), replacement);
      done = after;
    }
    let tail = held.length;
    if (!last)
      for (let n = Math.min(path.length - 1, held.length - done); n > 0; n--)
        if (held.subarray(held.length - n).equals(path.subarray(0, n))) {
          tail = held.length - n;
          break;
        }
    out.push(held.subarray(done, tail));
    return keep(out, tail);
  };
  const keep = (out: Uint8Array[], from: number): Uint8Array => {
    before = Buffer.concat([before, held.subarray(0, from)]).subarray(-2);
    held = Buffer.from(held.subarray(from));
    return Buffer.concat(out);
  };
  return {
    push(chunk) {
      held = held.length > 0 ? Buffer.concat([held, chunk]) : Buffer.from(chunk);
      return work(false);
    },
    end: () => work(true),
  };
}
