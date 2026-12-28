import { mkdir } from "node:fs/promises";
import path from "node:path";
import { RUNNER_SOCKET, type ToLaptop, type ToMachine } from "../shared/protocol.ts";
import { serveWires, type Wire } from "../shared/wire.ts";
import { ArchiveError, buildBase, currentBase } from "./base.ts";
import { projectDirs } from "./dirs.ts";
import type { Running } from "./exec.ts";
import { sweepRuns } from "./layer.ts";
import { type Place, type Run, Runs, reasonFor } from "./runs.ts";
import { openStore } from "./store.ts";

// The machine's side of heatpipe: a system service that listens on a socket file. SSH brings the laptop's connections to it.

const runs = new Runs();
/** Tells this process from the next one. */
const runner = crypto.randomUUID().slice(0, 8);

async function open(msg: Extract<ToMachine, { t: "open" }>): Promise<Place & { hello: ToLaptop }> {
  const project = projectDirs(msg.project.key, msg.project.name);
  const store = await openStore(path.join(project.dir, "store.git"));
  const [base, have] = await Promise.all([currentBase(project), store.have()]);
  return { project, store, base, hello: { t: "hello", runner, have, base } };
}

/** One connection, until it ends. */
async function session(w: Wire<ToMachine, ToLaptop>): Promise<void> {
  let place: Place | null = null;
  let run: Run | null = null;
  const building: Running[] = [];
  let gone = false;
  const here = () => place ?? raise("say which project it is about first");
  const mine = () => (run?.isFollowedBy(w) ? run : null); // (a later connection may have taken the run over)
  try {
    for await (const { msg, body } of w.frames()) {
      try {
        if (msg.t === "open") {
          const { hello, ...rest } = await open(msg);
          place = rest;
          await w.send(hello);
        } else if (msg.t === "run") {
          run = await runs.start(msg.id, here(), msg.req, body);
          run.follow(w, 0);
        } else if (msg.t === "attach") {
          run = runs.get(msg.id);
          if (!run) await w.send({ t: "unknown", id: msg.id, runner });
          else {
            run.leave(w);
            await w.send({ t: "attached", stdin: run.stdinGot });
            run.follow(w, msg.from);
          }
        } else if (msg.t === "got") mine()?.got(msg.to);
        else if (msg.t === "stdin") mine()?.stdin(body);
        else if (msg.t === "stdinEnd") mine()?.stdinEnd();
        else if (msg.t === "signal") {
          if (run) mine()?.signal(msg.name);
          else for (const r of building) r.signal(msg.name);
        } else if (msg.t === "fetch") {
          await mine()?.sendFiles({ skip: new Set(msg.skip), part: msg.part }, w);
          await w.send({ t: "sent" });
        } else if (msg.t === "done") {
          if (mine()) void runs.drop(run!.id).catch(console.error);
          run = null;
        } else if (msg.t === "cancel") void runs.drop(msg.id).catch(console.error);
        else if (msg.t === "buildBase") {
          const { project, store } = here();
          const onStart = (r: Running) => {
            building.push(r);
            if (gone) r.signal("SIGKILL");
          };
          void buildBase(project, store, msg.req, body, (line) => void w.send({ t: "log", line }), onStart).then(
            (info) => w.send({ t: "base", info }),
            (e) => w.send({ t: "error", code: e instanceof ArchiveError ? "archive" : "base", message: e.message }),
          );
        }
      } catch (e) {
        await w.send({ t: "error", ...reasonFor(e as Error) });
      }
    }
  } finally {
    gone = true;
    run?.leave(w);
    for (const r of building) r.signal("SIGKILL");
    w.close();
  }
}
function raise(message: string): never {
  throw new Error(message);
}

if (process.argv[2] !== "serve") {
  console.error("heatpipe's runner is started by heatpipe");
  process.exit(2);
}
await mkdir(path.dirname(RUNNER_SOCKET), { recursive: true });
await sweepRuns(); // (whatever an earlier runner had going ended with it)
serveWires<ToMachine, ToLaptop>(RUNNER_SOCKET, (w) => void session(w).catch(console.error));
