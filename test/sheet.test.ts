import { expect, test } from "bun:test";
import { C, heat } from "../src/status/colors.ts";
import { bar, clean, fit, makeSheet, plain, spell } from "../src/status/sheet.ts";
import { testSheet } from "./sheet.ts";

test("text that anybody may have typed is one line, without what a terminal would obey", () => {
  expect(clean("a\nb\tc\x1b[31md")).toBe("a b cd");
  expect(clean("bash -c \nexport A=1;   echo \x07ok\r\n")).toBe("bash -c export A=1; echo ok");
  expect(clean("a\x1b]0;title\x07b\x1b[2Jc")).toBe("abc");
  expect(clean("abc\u202edef\u200b\u2066x\ufeff")).toBe("abcdefx"); // (letters that turn others around, or have no width)
});

test("text fits: cut with … by the width it has on the screen, and filled up", () => {
  expect(fit("a\nb\tc\x1b[31md", 10)).toBe("a b cd    ");
  expect(fit("pnpm test packages/core", 12)).toBe("pnpm test p…");
  expect(fit("abc", 3)).toBe("abc");
  const wide = fit("日本語テスト", 5);
  expect([Bun.stringWidth(wide), wide.trimEnd().at(-1)]).toEqual([5, "…"]);
  expect(fit("日本語テスト", 6)).toBe("日本… ");
  expect(Bun.stringWidth(fit("👩‍👩‍👧 family 🚀🚀🚀", 9))).toBe(9);
  expect([fit("abc", 1), fit("abc", 0), fit("", 3)]).toEqual(["…", "", "   "]);
});

test("of a line that was written over again and again, the last state is shown, however long that went on", () => {
  const state = (i: number) =>
    `frame=${i} fps=30 size=${i * 40}kB time=00:00:${i % 60} bitrate=1200kbits/s speed=1.2x   `;
  const line = Array.from({ length: 900 }, (_, i) => state(i)).join("\r");
  expect(line.length).toBeGreaterThan(40_000);
  expect(plain(line)).toStartWith("frame=899 ");
  expect(plain(`${line}\r\x1b[K\r  `)).toStartWith("frame=899 "); // (wiped before the next one)
  expect(plain("10%\r\x1b[31m20%\x1b[0m\r")).toBe("20%");
  expect([plain(""), plain("\r\r"), plain("  a")]).toEqual(["", "", "  a"]);
  expect(plain("x".repeat(9000)).length).toBe(4000);
  const start = performance.now();
  for (let i = 0; i < 20; i++) plain("\r".repeat(256 * 1024));
  expect((performance.now() - start) / 20).toBeLessThan(5);
});

test("5,000 letters are cut in under a millisecond", () => {
  for (const letters of ["x", "日", " ", "\x1b[31m"]) {
    const long = letters.repeat(Math.ceil(5000 / letters.length));
    fit(long, 40);
    // (the best of a few: whatever else the laptop does at that moment isn't meant)
    const times = Array.from({ length: 20 }, () => {
      const start = performance.now();
      fit(long, 40);
      return performance.now() - start;
    });
    expect(Math.min(...times)).toBeLessThan(1);
  }
});

test("a bar for a share, and something for whatever isn't nothing", () => {
  expect([0, 0.001, 0.5, 1, 7].map(bar)).toEqual([" ", "▁", "▄", "█", "█"]);
  expect([bar(-1), bar(Number.NaN)]).toEqual([" ", " "]);
});

test("how long, in words", () => {
  const S = 1000;
  expect([44 * S, 59_600, 225 * S, 14 * 60 * S].map((ms) => spell(ms))).toEqual([
    "44 s",
    "1 min 0 s",
    "3 min 45 s",
    "14 min 0 s",
  ]);
  expect([65 * 60 * S, 3 * 86_400 * S, 47 * 3600 * S].map((ms) => spell(ms))).toEqual([
    "1 h 5 min",
    "3 days",
    "47 h 0 min",
  ]);
  expect([44 * S, 225 * S, 65 * 60 * S, 3 * 86_400 * S].map((ms) => spell(ms, true))).toEqual([
    "44s",
    "3m 45s",
    "1h 5m",
    "3 days",
  ]);
  expect([spell(0), spell(-5)]).toEqual(["0 s", "0 s"]);
});

test("letters lie on the ground that is there", () => {
  const s = makeSheet(10, 3);
  s.ground(2, 1, 4, 1, C.groundA);
  s.text("abcdef", 0, 1, C.ink, { bold: true, link: false });
  expect(s.at(1, 1)).toEqual({ char: "b", fg: C.ink, bg: C.page, bold: true, link: false });
  expect(s.at(2, 1)).toEqual({ char: "c", fg: C.ink, bg: C.groundA, bold: true, link: false });
  s.text("x", 3, 1, heat(0.5), { bg: C.chosen });
  expect(s.at(3, 1)).toEqual({ char: "x", fg: heat(0.5), bg: C.chosen, bold: false, link: false });
  s.clear();
  expect(s.at(3, 1)).toEqual({ char: " ", fg: C.ink, bg: C.page, bold: false, link: false });
});

test("what is outside the sheet is cut off", () => {
  const s = makeSheet(5, 2);
  s.text("abcdefgh", -2, 0, C.ink);
  s.text("日本語", 0, 1, C.ink); // (half a letter doesn't fit)
  s.text("no", 0, 2, C.ink);
  s.text("no", 0, -1, C.ink);
  s.ground(-5, -5, 50, 50, C.groundB);
  expect(s.lines()).toEqual(["cdefg", "日本 "]);
  const t = makeSheet(6, 1);
  t.right("abc", 6, 0, C.ink);
  t.right("日", 2, 0, C.ink);
  expect(t.lines()).toEqual(["日 abc"]);
});

test("the tests' own sheet refuses a letter over another, and a colour of its own", () => {
  const s = testSheet(10, 2);
  s.text("a b", 0, 0, C.ink);
  s.text("c", 1, 0, C.ink); // (a space is nothing)
  expect(() => s.text("d", 2, 0, C.ink)).toThrow('"d" lies over "b"');
  expect(() => s.text("d", 5, 0, "#123456")).toThrow("DESIGN.md");
  expect(() => s.ground(0, 0, 1, 1, "#ffffff")).toThrow("DESIGN.md");
  expect(s.toString()).toBe("acb\n");
});

test("a link is a piece of its own", () => {
  const s = makeSheet(20, 1);
  s.text("in a/b now", 0, 0, C.ink);
  s.text("a/b", 3, 0, C.ink, { link: true });
  const pieces: [string, boolean][] = [];
  s.pieces((text, _x, _y, cell) => void (text.trim() && pieces.push([text, cell.link])));
  expect(pieces).toEqual([
    ["in", false],
    ["a/b", true],
    ["now", false],
  ]);
});
