import { expect, test } from "bun:test";
import path from "node:path";
import { LaterError, needMachine } from "../src/laptop/ask.ts";
import type { FromDaemon, ToDaemon } from "../src/laptop/messages.ts";
import { serveWires } from "../src/shared/wire.ts";
import { tempDir } from "./fixtures.ts";

// What a command says to the daemon, with something in the daemon's place.

test("a command that stood in the queue has no patience left to run out: the next daemon keeps it too", async () => {
  const before = process.env.HEATPIPE_SOCKETS;
  process.env.HEATPIPE_SOCKETS = await tempDir();
  const asked: { patience?: number; since?: number }[] = [];
  const server = serveWires<ToDaemon, FromDaemon>(
    path.join(process.env.HEATPIPE_SOCKETS, "daemon.sock"),
    async (wire) => {
      await wire.send({ t: "hello", pid: process.pid });
      for await (const { msg } of wire.frames()) {
        if (msg.t !== "need") continue;
        asked.push({ patience: msg.patience, since: msg.since });
        if (asked.length === 1) {
          await wire.send({ t: "log", line: "waiting for room", queued: true });
          wire.close(); // (this daemon is no more)
        } else await wire.send({ t: "later", message: "none" });
      }
    },
  );
  try {
    const said: string[] = [];
    const m = needMachine({
      ...{ account: "work", project: { key: "app-1", name: "app" }, dir: "/", base: false, maxMs: 1000 },
      ...{ command: "x", patience: 75_000, say: (line) => said.push(line) },
    });
    await expect(m.first()).rejects.toBeInstanceOf(LaterError);
    m.close();
    expect(said).toEqual(["waiting for room"]);
    expect(asked.map((x) => x.patience)).toEqual([75_000, undefined]);
    expect(asked[1]!.since).toBe(asked[0]!.since!);
  } finally {
    server.stop();
    if (before === undefined) delete process.env.HEATPIPE_SOCKETS;
    else process.env.HEATPIPE_SOCKETS = before;
  }
});
