import { openPage } from "../src/status/page.ts";

// The page with something else drawn on it, for what a test can't have happen in the real one.

let drawn = 0;
const breaks = () => {
  if (++drawn > 2) throw new Error("the ink has run out");
  return [];
};
openPage({ draw: process.argv[2] === "breaks" ? breaks : undefined }).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`heatpipe: ${e.message}\n`);
    process.exit(125);
  },
);
