import { afterEach, beforeAll, expect, test } from "bun:test";
import { chmod, lstat, readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { LinkLostError, openLink, openProject } from "../../src/laptop/link.ts";
import { receiver } from "../../src/laptop/receive.ts";
import { type Dial, GoneError, type RunOn, runOn } from "../../src/laptop/run.ts";
import { takeSnapshot } from "../../src/laptop/snapshot.ts";
import { chaosProxy, randomFrom } from "../chaos.ts";
import { tempDir } from "../fixtures.ts";
import { type Machine, newProject, startMachine, tunnel } from "./machine.ts";

const SEED = Number(process.env.HEATPIPE_SEED ?? 1);
let m: Machine;
let direct: string;
let stateRoot: string;
beforeAll(async () => {
  m = await startMachine();
  [{ socket: direct }, stateRoot] = await Promise.all([tunnel(m), tempDir()]);
}, 300_000);
const proxies: { stop(): void }[] = [];
afterEach(() => {
  for (const p of proxies.splice(0)) p.stop();
});
const breaking = async (seed: number, everyBytes: [number, number]) => {
  const p = await chaosProxy(direct, { seed, everyBytes });
  proxies.push(p);
  return p;
};
const NEVER: [number, number] = [1e12, 1e12];

/** Connects again at once, as often as it takes. */
const dialer = (socket: string, project = newProject()): Dial => ({
  async first() {
    for (;;)
      try {
        return await openProject(socket, project);
      } catch (e) {
        if (!(e instanceof LinkLostError)) throw e;
      }
  },
  again: () => openLink(socket),
});

type Extra = Partial<RunOn> & { stdin?: ReadableStream<Uint8Array> | null; dir?: string; saw?: (text: string) => void };
async function go(dial: Dial, argv: string[], o: Extra = {}) {
  const { stdin, dir = await tempDir({ "a.txt": "a\n" }), saw, ...rest } = o;
  const snapshot = await takeSnapshot(dir, { stateRoot });
  const text = { 1: [] as Uint8Array[], 2: [] as Uint8Array[] };
  const events: string[] = [];
  const out = rest.out ?? [];
  const back = receiver(out, [snapshot], Date.now());
  const r = { snapshot, withs: [], argv, env: {}, out, spec: null, depsKey: null, maxMs: 3_600_000, ...rest };
  const run = runOn(dial, r, {
    out(stream, bytes) {
      text[stream].push(bytes);
      saw?.(Buffer.from(bytes).toString());
    },
    log() {},
    async file(f) {
      if (f.kind === "missing") events.push(`missing ${f.path}`);
      else await back.put(f);
    },
    stdin: stdin ?? null,
    lost: () => void events.push("lost"),
    back: () => void events.push("back"),
  });
  const ended = await run.done.finally(back.drop);
  const [stdout, stderr] = [Buffer.concat(text[1]).toString(), Buffer.concat(text[2]).toString()];
  return { ...ended, stdout, stderr, events, notes: back.notes, dir, id: run.id };
}
const sum = (b: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

test("cut at random, a run gives exactly what an uncut one does: output, exit code and files", async () => {
  // Both streams, more input than fits in any buffer, a file, a link and something that isn't there.
  const script = `
    (for i in $(seq 1 20000); do echo "out $i ................................................................"; done) &
    (for i in $(seq 1 20000); do echo "err $i ................................................................" >&2; done) &
    wait
    sha256sum | cut -d' ' -f1 > got
    cat got
    mkdir -p made/deep
    (yes heatpipe | head -c 5000000; echo $((6*7))) > made/film
    chmod +x made/film
    ln -s film made/link
    echo x > made/deep/x
    exit 9`;
  const random = randomFrom(SEED);
  const input = Buffer.from(Uint8Array.from({ length: 3_000_000 }, () => random() * 256));
  const run = async (socket: string) => {
    const dir = await tempDir({ "a.txt": "a\n" });
    const out = [`${dir}/made`, `${dir}/nothing`];
    const r = await go(dialer(socket), ["sh", "-c", script], { stdin: new Response(input).body!, dir, out });
    const film = await readFile(`${dir}/made/film`);
    return {
      result: { code: r.code, stdout: sum(r.stdout), stderr: sum(r.stderr), size: r.stdout.length, notes: r.notes },
      files: {
        film: sum(film),
        mode: (await lstat(`${dir}/made/film`)).mode & 0o777,
        link: await readlink(`${dir}/made/link`),
        x: await readFile(`${dir}/made/deep/x`, "utf8"),
        all: (await readdir(dir, { recursive: true })).sort(),
        missing: r.events.filter((e) => e.startsWith("missing")).length,
      },
      last: r.stdout.trimEnd().split("\n").at(-1),
      losses: r.events.filter((e) => e === "lost").length,
      returns: r.events.filter((e) => e === "back").length,
    };
  };
  const whole = await run((await breaking(0, NEVER)).socket);
  expect(whole.last).toBe(sum(input));
  expect(whole.losses).toBe(0);
  for (let i = 0; i < 6; i++) {
    const p = await breaking(SEED * 1000 + i, [20_000, 1_500_000]);
    const cut = await run(p.socket);
    expect({ i, ...cut.result }).toEqual({ i, ...whole.result });
    expect(cut.files).toEqual(whole.files);
    expect(cut.last).toBe(whole.last);
    expect(p.cuts).toBeGreaterThan(8);
    expect(cut.returns).toBe(cut.losses);
  }
}, 90_000);

test("a run that ended while nobody was connected is told in full", async () => {
  const p = await breaking(1, NEVER);
  const dial = dialer(p.socket);
  const slow: Dial = {
    first: dial.first,
    async again(since) {
      await Bun.sleep(1500);
      return dial.again(since);
    },
  };
  const r = await go(slow, ["sh", "-c", "echo one; sleep 0.5; echo two; exit 4"], {
    saw: (text) => text.includes("one") && p.cut(),
  });
  expect(r).toMatchObject({ code: 4, stdout: "one\ntwo\n", events: ["lost", "back"] });
});

test("a connection lost before the run arrived: it is sent again, and runs once", async () => {
  // The first connection breaks in the middle of what is sent for the run.
  const dir = await tempDir({ "big.bin": "x".repeat(10) });
  await Bun.write(`${dir}/big.bin`, crypto.getRandomValues(new Uint8Array(3_000_000)));
  const counter = `/w/c-${crypto.randomUUID().slice(0, 8)}`;
  await m.sh(`mkdir ${counter} && chmod 777 ${counter}`);
  const [p, whole] = [await breaking(3, [1_000_000, 1_000_001]), await breaking(4, NEVER)];
  const dial: Dial = { first: dialer(p.socket).first, again: dialer(whole.socket).again };
  const r = await go(dial, ["sh", "-c", `echo ran >> ${counter}/n; wc -c < big.bin`], { dir });
  expect(r).toMatchObject({ code: 0, stdout: "3000000\n", events: ["lost", "back"] });
  expect(await m.sh(`cat ${counter}/n; rm -r ${counter}`)).toBe("ran");
});

test("a runner that was started again has lost the run, and it isn't run a second time", async () => {
  const counter = `/w/c-${crypto.randomUUID().slice(0, 8)}`;
  await m.sh(`mkdir ${counter} && chmod 777 ${counter}`);
  const dial = dialer(direct);
  const patient: Dial = {
    first: dial.first,
    async again(since) {
      for (;;)
        try {
          const l = await openLink(direct);
          await l.wire.send({ t: "attach", id: "ffffff", from: 0 }); // (is anybody there?)
          if (!(await l.frames.next()).done) return await dial.again(since);
        } catch {
          await Bun.sleep(100);
        }
    },
  };
  let killed = false;
  const run = go(patient, ["sh", "-c", `echo ran >> ${counter}/n; echo up; sleep 30`], {
    saw(text) {
      if (killed || !text.includes("up")) return;
      killed = true;
      void m.sh("systemctl kill -s KILL heatpipe-runner");
    },
  });
  const e = await run.catch((e) => e);
  expect(e).toBeInstanceOf(GoneError);
  expect(e.message).toContain("Run the command again");
  expect(await m.sh(`cat ${counter}/n; rm -r ${counter}`)).toBe("ran");
}, 20_000);

test("when the machine is given up, the waiting command says what happened", async () => {
  const p = await breaking(5, NEVER);
  const gone = new GoneError();
  const dial: Dial = { first: dialer(p.socket).first, again: () => Promise.reject(gone) };
  const e = await go(dial, ["sh", "-c", "echo one; sleep 5"], { saw: () => p.cut() }).catch((e) => e);
  expect(e).toBe(gone);
  expect(e.message).toBe(
    "Your laptop was away for more than an hour, so the machine and the result are gone. Run the command again.",
  );
});

test("Ctrl-C while the connection is away reaches the command when it is back", async () => {
  const p = await breaking(6, NEVER);
  const dial = dialer(p.socket);
  const snapshot = await takeSnapshot(await tempDir(), { stateRoot });
  let text = "";
  const base = { snapshot, withs: [], env: {}, out: [], spec: null, depsKey: null, maxMs: 60_000 };
  const back = Promise.withResolvers<void>();
  const slow: Dial = { first: dial.first, again: (since) => back.promise.then(() => dial.again(since)) };
  const argv = ["sh", "-c", "trap 'echo stopping; exit 7' INT; echo up; while :; do sleep 0.1; done"];
  const run = runOn(
    slow,
    { ...base, argv },
    {
      out(_, b) {
        text += Buffer.from(b).toString();
        if (text === "up\n") p.cut();
      },
      log() {},
      file() {},
      stdin: null,
      lost() {
        run.signal("SIGINT");
        back.resolve();
      },
      back() {},
    },
  );
  expect((await run.done).code).toBe(7);
  expect(text).toBe("up\nstopping\n");
});

test("a file written on the laptop before the loss isn't sent again, so an edit made since stays", async () => {
  const p = await breaking(7, NEVER);
  const dir = await tempDir();
  await chmod(dir, 0o755);
  let files = 0;
  const snapshot = await takeSnapshot(dir, { stateRoot });
  const out = [`${dir}/a`, `${dir}/b`];
  const seen: string[] = [];
  const r = {
    snapshot,
    withs: [],
    argv: ["sh", "-c", "echo 1 > a; echo 2 > b"],
    env: {},
    out,
    spec: null,
    depsKey: null,
    maxMs: 60_000,
  };
  await runOn(dialer(p.socket), r, {
    out() {},
    log() {},
    file(f) {
      seen.push(path.basename(f.path));
      if (++files === 1) p.cut();
    },
    stdin: null,
    lost() {},
    back() {},
  }).done;
  expect(seen).toEqual(["a", "b"]);
});
