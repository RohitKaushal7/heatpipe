import { appendFileSync } from "node:fs";
import { openPage } from "../src/status/page.ts";
import type { Source } from "../src/status/source.ts";
import { FLEETS, listed, pastOf, setupOf, statusOf } from "./fleet.ts";

// The page with something else drawn on it, for what a test can't have happen in the real one.

const what = process.argv[2];
// (it must never go on by itself: once, one of these was started as the daemon, and started another, and so on)
const WAYS = ["breaks", "acts", "late", "stays", "mute", "no-record"];
if (!WAYS.includes(what ?? "")) throw new Error(`this program is for a test, and does these things only: ${WAYS}`);

/** Machines that are made up, and a file that says what was asked of them. */
const done = (line: string) => appendFileSync(process.argv[3]!, `${line}\n`);
const acts: Source = {
  async status() {
    if (what === "mute") throw new Error("heatpipe's daemon didn't start. Its log is in /there/daemon.log.");
    const { runs } = pastOf(FLEETS.one, Date.now(), 7);
    const kept = what === "stays" ? runs.map((r) => ({ id: r.id, command: r.command, for: 1000 })) : [];
    return statusOf(FLEETS.one, Date.now(), { kept });
  },
  past() {
    if (what === "no-record") throw new Error("the record can't be read");
    return pastOf(FLEETS.one, Date.now(), 7);
  },
  output: async (id) => [`output of ${id}`],
  degrees: () => 47,
  waitingCosts: async () => 0.2,
  setup: async () =>
    setupOf(Date.now(), {
      file: "/there/config.toml",
      projects: [listed("shop", { file: "/there/projects/shop.toml" })],
    }),
  async open(file) {
    done(`open ${file}`);
    return "config.toml is opened.";
  },
  stop(r) {
    done(`stop ${r.id}`);
    return `"${r.command}" has been asked to stop`;
  },
  async down(name, force) {
    done(`down ${name} ${force}`);
    if (what === "late") {
      while (!(await Bun.file(`${process.argv[3]}.go`).exists())) await Bun.sleep(20);
      setTimeout(() => done("answered"), 100); // (when the page has it)
    }
    return force
      ? { ok: true, message: `${name} is deleted` }
      : { ok: false, busy: true, message: `${name} is in use.` };
  },
  async turn(on) {
    done(`turn ${on}`);
    return "turned off. Commands run on your laptop until you turn it on again.";
  },
  leave: () => done("leave"),
};

let drawn = 0;
const breaks = {
  draw() {
    if (++drawn > 2) throw new Error("the ink has run out");
    return [];
  },
  isMoving: () => true,
};
openPage(what === "breaks" ? { drawer: breaks } : { source: acts }).then(
  (end) => {
    if (typeof end === "object") done(`shell ${end.shell}`);
    if (what === "stays") return void setTimeout(() => {}, 15_000); // (as a shell that waits for its machine)
    process.exit(typeof end === "number" ? end : 0);
  },
  (e) => {
    process.stderr.write(`heatpipe: ${e.message}\n`);
    process.exit(125);
  },
);
