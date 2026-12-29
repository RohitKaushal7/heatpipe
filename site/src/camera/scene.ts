// Where everything in the picture is: a laptop's keyboard at the bottom, a machine's sixteen cores at the right, and three heat pipes
// that go from one to the other. In CSS pixels, worked out anew for each size of the window.

export type Box = { x: number; y: number; w: number; h: number };
export type Point = [x: number, y: number];
export type Key = Box & { key: string; label: string };
export type Scene = {
  w: number;
  h: number;
  /** Narrow: the machine stands above the keyboard, and its commands beside it. */
  isTall: boolean;
  /** From one key to the next. */
  pitch: number;
  keys: Key[];
  deck: Box;
  /** The hottest spot. */
  chip: { x: number; y: number };
  core: number;
  cores: Box[];
  manifold: Box;
  pipes: Point[][];
  pipeWidth: number;
  /** Where the words go. */
  laptopSays: { x: number; y: number };
  machineSays: { x: number; y: number };
  /** None where there is no room for them. */
  jobs: { x: number; y: number } | null;
};
/** What the list of commands takes. */
const JOBS = { w: 225, narrow: 120, h: 4 * 20 };
/** What the page has put there: the space at its sides, where the switch ends, and where all of the text does. */
export type Taken = { gutter: number; switchEnds: number; textEnds: number };

type KeyCap = [key: string, width?: number, label?: string];
const letters = (all: string): KeyCap[] => [...all].map((k) => [k]);
const ROWS: KeyCap[][] = [
  [...letters("`1234567890-="), ["Backspace", 1.6, "delete"]],
  [["Tab", 1.5, "tab"], ...letters("qwertyuiop[]"), ["\\", 1.1]],
  [["CapsLock", 1.8, "caps"], ...letters("asdfghjkl;'"), ["Enter", 1.8, "return"]],
  [["Shift", 2.3, "shift"], ...letters("zxcvbnm,./"), ["Shift", 2.3, "shift"]],
  [
    ...([
      ["Control", 1.25, "ctrl"],
      ["Fn", 1, "fn"],
      ["Alt", 1, "alt"],
      ["Meta", 1.25, "super"],
    ] as KeyCap[]),
    ...([
      [" ", 5.6, ""],
      ["Meta", 1.25, "super"],
      ["Alt", 1, "alt"],
    ] as KeyCap[]),
    ...([
      ["ArrowLeft", 0.75, ""],
      ["ArrowUp", 0.75, ""],
      ["ArrowRight", 0.75, ""],
    ] as KeyCap[]),
  ],
];
const WIDTH = 14.6;
const clamp = (x: number, least: number, most: number) => Math.min(most, Math.max(least, x));

export function sceneOf(w: number, h: number, t: Taken): Scene {
  const isTall = w < 760;
  const pitch = isTall ? w / 9.6 : clamp(w * 0.0452, 44, 92);
  const deckWidth = WIDTH * pitch;
  const left = isTall ? (w - deckWidth) / 2 : t.gutter - pitch * 0.1;
  // The keyboard is cut off by the window's lower edge, and by more of it where the text needs the space.
  const top = Math.max(h - (isTall ? 4.1 : 4.5) * pitch, t.textEnds + pitch * 0.3 + (isTall ? 106 : 76));
  const keys: Key[] = [];
  for (const [j, row] of ROWS.entries()) {
    let x = left;
    for (const [key, width = 1, label = key] of row) {
      const inset = pitch * 0.05;
      keys.push({ key, label, x: x + inset, y: top + j * pitch + inset, w: width * pitch - 2 * inset, h: pitch * 0.9 });
      x += width * pitch;
    }
  }

  const above = isTall ? t.switchEnds + 14 : Math.max(112, h * 0.145);
  // (four cores, the gaps and the manifold come to 4.9 cores)
  const core = isTall
    ? Math.min(w * 0.115, h * 0.056, (top - 36 - above) / 5)
    : Math.min(w * 0.0625, h * 0.099, (top - pitch * 0.3 - 14 - above) / 4.9);
  const gap = core * 0.14;
  const side = 4 * core + 3 * gap;
  const x0 = w - side - t.gutter;
  const y0 = isTall ? Math.max(above, top - side - core * 1.15 - 56) : above;
  const cores = Array.from({ length: 16 }, (_, i) => ({
    ...{ x: x0 + (i % 4) * (core + gap), y: y0 + Math.floor(i / 4) * (core + gap) },
    ...{ w: core, h: core },
  }));
  const manifold = { x: x0, y: y0 + 4 * (core + gap), w: side, h: core * 0.34 };

  const chip = { x: left + pitch * (isTall ? 6.4 : 6.1), y: top + pitch * 1.5 };
  const apart = isTall ? 13 : pitch * 0.4;
  const bend = isTall ? 16 : pitch * 0.8;
  const pipes = [0, 1, 2].map((i) => {
    const y = chip.y + (i - 1) * apart;
    const x = x0 + side * (0.2 + 0.3 * i);
    const points: Point[] = [];
    for (let at = chip.x - pitch * (1.4 - 0.3 * i); at < x - bend; at += 3) points.push([at, y]);
    for (let a = 0; a <= 1; a += 0.04) {
      const angle = (a * Math.PI) / 2;
      points.push([x - bend + Math.sin(angle) * bend, y - bend + Math.cos(angle) * bend]);
    }
    for (let at = y - bend; at > manifold.y + manifold.h / 2; at -= 3) points.push([x, at]);
    return points;
  });

  const beside = Math.max(y0 + 4, t.textEnds + 12);
  const laptopSays = { x: isTall ? t.gutter : chip.x - 17, y: top - pitch * 0.3 - (isTall ? 50 : 66) };
  const jobs = isTall
    ? { x: t.gutter, y: beside + 44 }
    : { x: Math.max(left + deckWidth + pitch * 0.55, x0), y: Math.min(h - 118, chip.y + pitch * 0.95) };
  const hasRoom = isTall
    ? jobs.y + JOBS.h < laptopSays.y - 6 && jobs.x + JOBS.narrow < x0
    : jobs.x + JOBS.w < w - t.gutter / 2 && jobs.y + JOBS.h < h;
  return {
    ...{ w, h, isTall, pitch, keys, chip, core, cores, manifold, pipes, pipeWidth: isTall ? 8 : pitch * 0.21 },
    deck: { x: left - pitch * 0.3, y: top - pitch * 0.3, w: deckWidth + pitch * 0.6, h: h + pitch },
    laptopSays,
    machineSays: isTall ? { x: t.gutter, y: beside } : { x: x0, y: y0 - 52 },
    jobs: hasRoom ? jobs : null,
  };
}
