import { openPage } from "../src/status/page.ts";

// The page with something else drawn on it, for what a test can't have happen in the real one.

if (process.argv[2] !== "breaks") throw new Error("this program is for a test, and does one thing only");
let drawn = 0;
const breaks = {
  draw() {
    if (++drawn > 2) throw new Error("the ink has run out");
    return [];
  },
  isMoving: () => true,
};
openPage({ drawer: breaks }).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`heatpipe: ${e.message}\n`);
    process.exit(125);
  },
);
