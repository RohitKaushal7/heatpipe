import { expect, test } from "bun:test";
import { pathRewriter } from "../src/laptop/paths.ts";

/** The text sent through in pieces cut at `cuts`. */
function through(text: string, cuts: number[]): string {
  const r = pathRewriter("/w/app", "/home/me/code/app");
  const all = Buffer.from(text);
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const c of [...cuts, all.length]) {
    parts.push(r.push(all.subarray(at, c)));
    at = c;
  }
  return Buffer.concat([...parts, r.end()]).toString();
}

const CASES: [string, string][] = [
  ["at /w/app/src/a.ts:3:1\n", "at /home/me/code/app/src/a.ts:3:1\n"],
  ["file:///w/app/x.js", "file:///home/me/code/app/x.js"],
  ["cd /w/app", "cd /home/me/code/app"],
  [
    "(/w/app) '/w/app' /w/app:/w/app/b",
    "(/home/me/code/app) '/home/me/code/app' /home/me/code/app:/home/me/code/app/b",
  ],
  ["/w/apple /w/app-two /w/app.old /w/app_x", "/w/apple /w/app-two /w/app.old /w/app_x"],
  ["/srv/w/app/x ./w/app a/w/app", "/srv/w/app/x ./w/app a/w/app"],
  ["/w/a /w /", "/w/a /w /"],
  ["ünï /w/app/ü ", "ünï /home/me/code/app/ü "],
  ["done in /w/app.", "done in /home/me/code/app."],
  ["", ""],
];

test("paths are rewritten wherever the text is cut, and nothing else is", () => {
  for (const [text, want] of CASES) {
    const n = Buffer.from(text).length;
    expect(through(text, [])).toBe(want);
    for (let a = 0; a <= n; a++) for (let b = a; b <= n; b++) expect(through(text, [a, b])).toBe(want);
  }
});

test("text without a path isn't held back", () => {
  const r = pathRewriter("/w/app", "/x");
  expect(Buffer.from(r.push(Buffer.from("Continue? [y/n] "))).toString()).toBe("Continue? [y/n] ");
});

test("binary output comes through whole", () => {
  const bytes = crypto.getRandomValues(new Uint8Array(60_000));
  const r = pathRewriter("/w/app", "/x");
  const out = Buffer.concat([r.push(bytes.subarray(0, 30_001)), r.push(bytes.subarray(30_001)), r.end()]);
  expect(out.equals(Buffer.from(bytes))).toBe(true);
});
