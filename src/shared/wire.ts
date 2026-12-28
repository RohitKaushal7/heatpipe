import { chmodSync, rmSync } from "node:fs";
import net from "node:net";
import { encode, FrameReader, MAX_BODY } from "./protocol.ts";

/** Messages in both directions over a socket. A side that reads slowly holds the other back, however much there is. */
export type Wire<In, Out> = {
  /** True once it is handed over; false if the other side is gone. Waits while that one is behind. */
  send(msg: Out, body?: Uint8Array): Promise<boolean>;
  /** Frames that are encoded already, whole ones only. */
  raw(frames: Uint8Array): Promise<boolean>;
  /** `bytes` is what the frame took, its header included. Ends when the other side goes, for whatever reason. */
  frames(): AsyncGenerator<{ msg: In; body: Uint8Array; bytes: number }>;
  /** What was sent before still arrives. */
  close(): void;
  closed: Promise<void>;
};

/** A piece of the next message's body, which is too large for one frame. */
const PART = { t: "part" };

function wire<In, Out>(socket: net.Socket): Wire<In, Out> {
  const closed = Promise.withResolvers<void>();
  let gone = false;
  socket.on("error", () => {}); // ("close" follows, and says it all)
  socket.once("close", () => {
    gone = true;
    closed.resolve();
  });
  // Without a reader nothing is taken from the socket, not even its end. So it is read from the start, up to what the stream
  // holds by itself, and the rest stays with the sender.
  socket.on("readable", () => {});

  const raw = async (bytes: Uint8Array): Promise<boolean> => {
    if (gone || socket.writableEnded) return false;
    if (!socket.write(bytes)) {
      const drained = Promise.withResolvers<void>();
      socket.once("drain", drained.resolve);
      await Promise.race([drained.promise, closed.promise]);
      socket.off("drain", drained.resolve);
    }
    return !gone;
  };
  let turn: Promise<unknown> = Promise.resolve();
  return {
    raw,
    send(msg, body = new Uint8Array()) {
      if (body.length <= MAX_BODY) return raw(encode(msg as object, body));
      // Its pieces must not have another message between them, so large ones take turns with each other.
      const all = turn.then(async () => {
        let at = 0;
        for (; body.length - at > MAX_BODY; at += MAX_BODY) await raw(encode(PART, body.subarray(at, at + MAX_BODY)));
        return raw(encode(msg as object, body.subarray(at)));
      });
      turn = all;
      return all;
    },
    async *frames() {
      const reader = new FrameReader<In | typeof PART>();
      let parts: Uint8Array[] = [];
      let bytes = 0;
      try {
        for await (const chunk of socket)
          for (const f of reader.push(chunk)) {
            bytes += f.bytes;
            if ((f.msg as { t?: string }).t === PART.t) {
              parts.push(f.body);
              continue;
            }
            const body = parts.length > 0 ? Buffer.concat([...parts, f.body]) : f.body;
            yield { msg: f.msg as In, body, bytes };
            parts = [];
            bytes = 0;
          }
      } catch (e) {
        if (!gone && !socket.destroyed) throw e; // (a frame that makes no sense; a line that broke is only an end)
      }
    },
    // Once ours is on its way. What the other side still had to say is not waited for.
    close: () => void socket.end(() => socket.destroy()),
    closed: closed.promise,
  };
}

export function connectWire<In, Out>(path: string): Promise<Wire<In, Out>> {
  return new Promise((done, fail) => {
    const socket = net.connect({ path });
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.off("error", fail);
      done(wire(socket));
    });
  });
}

/** Listens at `path`, for this user only. What an earlier process left there is replaced. */
export function serveWires<In, Out>(
  path: string,
  on: (w: Wire<In, Out>) => void,
): { stop(): void; ready: Promise<void> } {
  rmSync(path, { force: true });
  const ready = Promise.withResolvers<void>();
  const server = net.createServer((socket) => on(wire(socket)));
  const before = process.umask(0o177);
  server.listen(path, () => {
    chmodSync(path, 0o600);
    ready.resolve();
  });
  process.umask(before);
  server.once("error", ready.reject);
  return { stop: () => void server.close(() => {}), ready: ready.promise };
}
