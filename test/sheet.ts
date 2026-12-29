import { C, heat } from "../src/status/colors.ts";
import { makeSheet, type Sheet } from "../src/status/sheet.ts";

const KNOWN = new Set<string>([...Object.values(C), ...Array.from({ length: 1001 }, (_, i) => heat(i / 1000))]);

/** A sheet that is strict: no letter on top of another, and no colour that isn't in DESIGN.md. */
export function testSheet(width: number, height: number) {
  const sheet = makeSheet(width, height);
  const alone = makeSheet(width, 1);
  const known = (hex: string | undefined) => {
    if (hex !== undefined && !KNOWN.has(hex)) throw new Error(`${hex} isn't a colour of DESIGN.md`);
  };
  const strict: Sheet = {
    width,
    height,
    text(s, x, y, fg, style) {
      known(fg);
      known(style?.bg);
      // Drawn on a line of its own first, to see which cells it takes.
      alone.clear();
      alone.text(s, x, 0, fg, style);
      for (let q = 0; q < width && y >= 0 && y < height; q++) {
        const [there, here] = [sheet.at(q, y).char, alone.at(q, 0).char];
        if (there !== " " && here !== " ")
          throw new Error(`"${s}" lies over "${there}" at ${q}, ${y}:\n${sheet.lines().join("\n")}`);
      }
      sheet.text(s, x, y, fg, style);
    },
    right(s, x, y, fg, style) {
      strict.text(s, x - Bun.stringWidth(s), y, fg, style);
    },
    ground(x, y, w, h, bg) {
      known(bg);
      sheet.ground(x, y, w, h, bg);
    },
  };
  const { at, lines } = sheet;
  return {
    ...{ ...strict, at, lines },
    /** Where this text is, or null. */
    find(text: string | RegExp): { x: number; y: number } | null {
      for (const [y, line] of lines().entries()) {
        const x = typeof text === "string" ? line.indexOf(text) : line.search(text);
        if (x >= 0) return { x, y };
      }
      return null;
    },
    /** As text, without the spaces at the ends of its lines. */
    toString: () =>
      lines()
        .map((l) => l.trimEnd())
        .join("\n"),
  };
}
export type TestSheet = ReturnType<typeof testSheet>;

/** The sizes every screen is looked at. */
export const SIZES = [
  [80, 24],
  [97, 29],
  [123, 38],
  [180, 50],
] as const;
