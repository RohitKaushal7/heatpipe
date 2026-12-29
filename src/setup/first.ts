import { tilde } from "../commands/common.ts";
import { askOnce } from "../commands/down.ts";
import { inFolder, parseRun } from "../commands/run.ts";
import { needMachine, RefusedError } from "../laptop/ask.ts";
import { offered } from "../laptop/choose.ts";
import { openCloud } from "../laptop/clouds.ts";
import { type CloudAccount, changeSize, isCloud, type Resolved, resolveProject } from "../laptop/config.ts";
import { openDb } from "../laptop/db.ts";
import { configDir, stateRoot } from "../laptop/places.ts";
import { readToken } from "../laptop/token.ts";
import { dollars } from "./account.ts";
import { type Guide, type Working, words } from "./guide.ts";

/** A machine, the base, and the first command. It stays until all of it has run; Ctrl-C deletes the machine that this made. */
export async function firstRun(cwd: string, p: Resolved, proof: string, guide: Guide): Promise<number> {
  const db = openDb(stateRoot());
  let { account } = p;
  const had = isCloud(account) ? db.machines(account.name).length > 0 : true;
  const long = isCloud(account) && account.cloud === "oracle" ? 2 : 4;
  const { base } = p.project;
  const steps = ["machine", "tools", ...(base?.install ? ["packages"] : []), ...(base?.warm ? ["warm-up"] : [])];
  let shown: Working;
  let stopping: Promise<never> | null = null;
  let asking: { close(): void } | null = null;
  const undo = (): Promise<never> => {
    stopping ??= (async () => {
      shown.end();
      asking?.close(); // (we don't need it any more, so if it is in use, then by another)
      if (!had) await deleteOurs(account.name, guide);
      guide.stopped();
      process.exit(130);
    })();
    return stopping;
  };
  process.removeAllListeners("SIGINT");
  const onInterrupt = () => void undo();
  process.on("SIGINT", onInterrupt);

  const since = performance.now();
  for (;;) {
    shown = guide.working(had ? "Getting the machine ready" : "Your first machine", {
      ...{ steps, about: had ? undefined : `about ${long} minutes` },
    });
    shown.begin("machine");
    const machine = needMachine({
      ...{ account: account.name, project: { key: p.key, name: p.project.name }, dir: cwd, maxMs: 0 },
      ...{ base: p.project.base !== null, command: "heatpipe init" },
      say: (text) => shown.say(text),
      step(text) {
        if (/^(installing |setting up )/.test(text)) shown.begin("tools", text);
        else if (text.startsWith("install: ")) shown.begin("packages", base?.install);
        else if (text.startsWith("warm-up: ")) shown.begin("warm-up", base?.warm?.replace(/ \|\| true$/, ""));
      },
    });
    asking = machine;
    try {
      const link = await machine.first();
      if (stopping) await stopping;
      shown.end(["Ready", `after ${spell(performance.now() - since)}`]);
      link.close();
      break;
    } catch (e) {
      if (stopping) await stopping;
      shown.end();
      const smaller =
        e instanceof RefusedError && e.status === 422 && isCloud(account)
          ? await offerSmaller(account, e, guide)
          : false;
      if (!smaller) throw e;
      ({ account } = await resolveProject(cwd, configDir()));
    } finally {
      machine.close();
    }
  }
  process.off("SIGINT", onInterrupt);
  guide.close();
  guide.command(proof);
  const start = performance.now();
  const code = await inFolder({ ...parseRun(["--"]), command: ["bash", "-c", proof] }, false).catch((e: Error) => {
    if (!base?.install || !e.message.startsWith("the install failed")) throw e;
    throw new Error(
      `${e.message.trimEnd()}\n\nThe packages are installed with: ${base.install}\nTo change that, run heatpipe init again and press Ctrl+E at this project, or edit ${tilde(p.project.file!)}`,
    );
  });
  if (code === 130) await undo();
  const took = spell(performance.now() - start);
  guide.over(
    code === 0,
    code === 0
      ? `It ran on the machine, with your files, in ${took}.`
      : `It ran on the machine, with your files, and exited with code ${code} after ${took}.`,
    [
      ...(code === 0
        ? []
        : [
            `The machine works. If the command needs anything else there, add it to ${tilde(p.project.file ?? "heatpipe.toml")}`,
          ]),
      `${code === 0 ? "From now on" : "Then run"}: ${words.ink(`heatpipe run -- ${proof}`)}`,
      ...(isCloud(account)
        ? [`The machine is saved and deleted ${account.idleMinutes} minutes after its last run.`]
        : []),
    ],
  );
  return code;
}
const spell = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

/** A new account can't have every size at first. */
async function offerSmaller(a: CloudAccount, e: Error, guide: Guide): Promise<boolean> {
  if (/limit/i.test(e.message)) return false; // (of how many machines there may be: a smaller one is one more too)
  const cloud = openCloud(a, (await readToken(a.name))!);
  const all = offered(await cloud.sizes(), a.region);
  const now = all.find((s) => s.slug === a.size);
  const next = all.filter((s) => s.cpus < (now?.cpus ?? 0)).at(-1);
  if (!next) return false;
  const yes = await guide.yes({
    title: `Continue with ${next.cpus} CPUs, ${dollars(next.price)} an hour?`,
    about: [
      e.message,
      ...(a.cloud === "digitalocean"
        ? [
            "New accounts can't use every size. You can ask DigitalOcean's support to raise the limit: https://cloudsupport.digitalocean.com",
          ]
        : []),
    ],
    settled: (yes) => [
      "Machine",
      yes ? `${next.cpus} CPUs, ${next.memory / 1024} GB` : "not a smaller one",
      `${dollars(next.price)} an hour`,
    ],
  });
  if (!yes) return false;
  if (!(await changeSize(configDir(), a.name, a.size, next.slug)))
    throw new Error(
      `Set size = "${next.slug}" under [accounts.${a.name}] in config.toml, and run heatpipe init again.`,
    );
  return true;
}

/** The machine that was made for this, also if it is only being made at this moment. Unless another command uses it by now. */
async function deleteOurs(account: string, guide: Guide): Promise<void> {
  const db = openDb(stateRoot());
  guide.note("Deleting the machine…");
  let busy = 0;
  for (const end = performance.now() + 10_000; performance.now() < end; await Bun.sleep(200)) {
    const all = db.machines(account).filter((m) => m.state !== "maybe");
    if (all.length === 0) continue; // (perhaps it is being asked for at this moment)
    const got = await Promise.all(all.map((m) => askOnce({ t: "down", name: m.name, force: false })));
    if (!got.some((g) => g.t === "down" && g.busy)) {
      for (const g of got) if (g.t === "down") guide.note(g.message);
      return;
    }
    busy ||= performance.now();
    if (performance.now() - busy < 2000) continue; // (what we ran there ourselves takes a moment to be over)
    guide.note("Another command is using the machine, so it will be deleted when that has finished.");
    return;
  }
}
