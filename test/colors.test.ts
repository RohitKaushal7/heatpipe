import { expect, test } from "bun:test";
import path from "node:path";
import { C, faded, heat } from "../src/status/colors.ts";

/** Of DESIGN.md's front matter. */
const design = Object.fromEntries(
  [
    ...(await Bun.file(path.resolve(import.meta.dir, "../DESIGN.md")).text())
      .split("\n---\n")[0]!
      .matchAll(/^\s*([a-z0-9-]+):\s*"(#[0-9a-f]{6})"/gm),
  ].map(([, name, hex]) => [name!, hex!]),
);
const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
/** How much two colours differ, as WCAG has it. */
function contrast(a: string, b: string): number {
  const light = (hex: string) => {
    const [r, g, u] = rgb(hex).map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * u!;
  };
  const [x, y] = [light(a), light(b)].toSorted((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

test("every colour is the one in DESIGN.md", () => {
  const dashed = (name: string) => name.replace(/[A-Z]/g, (l) => `-${l.toLowerCase()}`);
  const ours = Object.fromEntries(Object.entries(C).map(([name, hex]) => [dashed(name), hex]));
  const theirs = Object.fromEntries(Object.entries(design).filter(([name]) => !name.startsWith("heat-")));
  expect(ours).toEqual(theirs);
});

test("heat goes through the stops of DESIGN.md, and is black without any", () => {
  for (const [i, at] of [0.12, 0.28, 0.45, 0.6, 0.75, 0.88, 1].entries()) {
    const [got, want] = [rgb(heat(at)), rgb(design[`heat-${i + 1}`]!)];
    for (const [k, v] of got.entries()) expect(Math.abs(v - want[k]!)).toBeLessThanOrEqual(4);
  }
  expect([heat(0), heat(-1), heat(2)]).toEqual([C.page, C.page, design["heat-7"]!]);
  expect(heat(Number.NaN)).toBe(C.page);
});

test("what steps back stays at the cool end, and in order", () => {
  expect([faded(0), faded(1)]).toEqual([0.1, expect.closeTo(0.32, 6)]);
  expect(faded(0.7)).toBeGreaterThan(faded(0.3));
});

test("text can be read on each ground", () => {
  const poor: string[] = [];
  for (const text of ["ink", "soft", "dim", "memory", "cold", "good", "bad"] as const)
    for (const ground of ["page", "groundA", "groundB", "chosen"] as const) {
      const got = contrast(C[text], C[ground]);
      if (got < 4.5) poor.push(`${text} on ${ground}: ${got.toFixed(2)}`);
    }
  expect(poor).toEqual([]);
});
