import { mkdir, open as openFile, rm } from "node:fs/promises";
import path from "node:path";
import { encode, type ToLaptop } from "../shared/protocol.ts";

/** What a run has said, on this machine's disk until the laptop confirms that it has it. A connection reads it from wherever the
 * last one got to. Positions count bytes, and are always the end of a frame. */
export type Journal = ReturnType<typeof openJournal>;

type File = {
  write(b: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>;
  read(b: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
};
type Piece = { start: number; size: number; at: string; file: Promise<File> | null; held: Uint8Array | null };

const MAX_UNREAD = 1_000_000_000;
const PIECE = 64 * 1024 * 1024;
const CHUNK = 256 * 1024;

export function openJournal(
  dir: string,
  o: { maxUnread?: number; piece?: number; open?: (at: string, flags: string) => Promise<File> } = {},
) {
  const maxUnread = o.maxUnread ?? MAX_UNREAD;
  const pieceSize = o.piece ?? PIECE;
  const pieces: Piece[] = [];
  let size = 0;
  let confirmed = 0;
  let ended = false;
  let changed = Promise.withResolvers<void>();
  const change = () => {
    changed.resolve();
    changed = Promise.withResolvers();
  };
  let turn: Promise<unknown> = Promise.resolve();

  const append = async (frame: Uint8Array, last: boolean) => {
    // With nothing unread a frame of any size may go: waiting wouldn't help.
    while (!last && size > confirmed && size - confirmed + frame.length > maxUnread) await changed.promise;
    let piece = pieces.at(-1);
    if (!piece || piece.held || piece.size >= pieceSize) {
      const at = path.join(dir, `out-${size}`);
      if (pieces.length === 0 && !o.open) await mkdir(dir, { recursive: true });
      piece = { start: size, size: 0, at, file: (o.open ?? openFile)(at, "w+"), held: null };
      piece.file!.catch(() => {});
      pieces.push(piece);
    }
    try {
      const file = await piece.file!;
      // A disk that is almost full takes a part and says nothing: only asking for the rest shows it.
      for (let at = 0; at < frame.length; )
        at += (await file.write(frame, at, frame.length - at, piece.size + at)).bytesWritten;
      piece.size += frame.length;
    } catch (e) {
      if (!last) throw e;
      // The disk is full, and this is what says so: it waits in memory.
      pieces.push({ start: size, size: frame.length, at: "", file: null, held: frame });
    }
    size += frame.length;
    change();
  };

  return {
    get size() {
      return size;
    },
    /** Waits while too much is unread. `last`: goes in whatever happens, for a run's final words. */
    add(msg: ToLaptop, body?: Uint8Array, how: { last?: boolean } = {}): Promise<void> {
      const frame = encode(msg, body);
      const done = turn.then(() => append(frame, how.last ?? false));
      turn = done.catch(() => {});
      return done;
    },
    /** The laptop has everything up to here. */
    got(to: number): void {
      if (to <= confirmed) return;
      confirmed = Math.min(to, size);
      while (pieces.length > 1 && pieces[0]!.start + pieces[0]!.size <= confirmed) {
        const old = pieces.shift()!;
        void old.file
          ?.then((f) => f.close())
          .then(
            () => rm(old.at, { force: true }),
            () => {},
          );
      }
      change();
    },
    /** Nothing more will come. */
    end(): void {
      ended = true;
      change();
    },
    /** From `from` on: what there is, then what comes, whole frames at a time, until the end or until `stop`. */
    async *read(from: number, stop?: AbortSignal): AsyncGenerator<Uint8Array> {
      if (pieces.length > 0 && from < pieces[0]!.start)
        throw new Error("that part of the output is no longer available");
      const stopped = new Promise<void>((done) => stop?.addEventListener("abort", () => done(), { once: true }));
      let rest: Buffer = Buffer.alloc(0); // the beginning of a frame whose end is still to be read
      for (let at = from; !stop?.aborted; ) {
        const now = changed.promise;
        const piece = pieces.find((p) => at >= p.start && at < p.start + p.size);
        if (!piece) {
          if (ended && at >= size) return;
          await Promise.race([now, stopped]);
          continue;
        }
        const left = piece.start + piece.size - at;
        let chunk: Buffer;
        if (piece.held) chunk = Buffer.from(piece.held.subarray(at - piece.start));
        else {
          chunk = Buffer.allocUnsafe(Math.min(CHUNK, left));
          const { bytesRead } = await (await piece.file!).read(chunk, 0, chunk.length, at - piece.start);
          if (bytesRead === 0) throw new Error("part of the output can't be read from the machine's disk");
          chunk = chunk.subarray(0, bytesRead);
        }
        at += chunk.length;
        const all = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
        const whole = wholeFrames(all);
        rest = all.subarray(whole);
        if (whole > 0) yield all.subarray(0, whole);
      }
    },
    /** Lets go of the files. The folder they are in is the caller's to remove. */
    async close(): Promise<void> {
      this.end();
      await turn;
      for (const p of pieces) await p.file?.then((f) => f.close()).catch(() => {});
    },
  };
}

/** How many of these bytes are complete frames. */
function wholeFrames(b: Buffer): number {
  let at = 0;
  while (b.length - at >= 8) {
    const next = at + 8 + b.readUInt32BE(at) + b.readUInt32BE(at + 4);
    if (next > b.length) break;
    at = next;
  }
  return at;
}
