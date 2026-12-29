import { appendFileSync } from "node:fs";
import { openPage } from "../src/status/page.ts";
import type { Source } from "../src/status/source.ts";
import { FLEETS, pastOf, statusOf } from "./fleet.ts";

// The page with something else drawn on it, for what a test can't have happen in the real one.

const what = process.argv[2];
// (it must never go on by itself: once, one of these was started as the daemon, and started another, and so on)
if (what !== "breaks" && what !== "acts") throw new Error("this program is for a test, and does two things only");

/** Machines that are made up, and a file that says what was asked of them. */
const done = (line: string) => appendFileSync(process.argv[3]!, `${line}\n`);
const acts: Source = {
  status: async () => statusOf(FLEETS.one, Date.now()),
  past: () => pastOf(FLEETS.one, Date.now(), 7),
  output: async (id) => [`output of ${id}`],
  degrees: () => 47,
  stop(r) {
    done(`stop ${r.id}`);
    return `"${r.command}" is asked to stop`;
  },
  async down(name, force) {
    done(`down ${name} ${force}`);
    return force
      ? { ok: true, message: `${name} is deleted` }
      : { ok: false, busy: true, message: `${name} is in use.` };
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
openPage(what === "acts" ? { source: acts } : { drawer: breaks }).then(
  (end) => {
    if (typeof end === "object") done(`shell ${end.shell}`);
    process.exit(typeof end === "number" ? end : 0);
  },
  (e) => {
    process.stderr.write(`heatpipe: ${e.message}\n`);
    process.exit(125);
  },
);
