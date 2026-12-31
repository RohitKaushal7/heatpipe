import { C } from "./colors.ts";

// Cells to draw a screen on, and text that fits into them. It knows no terminal: page.ts brings a sheet onto one, and the tests
// read it as text.

/** `link`: something that can be opened, which is underlined. */
export type Style = { bg?: string; bold?: boolean; link?: boolean };
export type Cell = { char: string; fg: string; bg: string; bold: boolean; link: boolean };
export type Sheet = {
  readonly width: number;
  readonly height: number;
  /** On the ground that is there, unless it brings its own. What is outside the sheet is cut off, and a space covers nothing. */
  text(s: string, x: number, y: number, fg: string, style?: Style): void;
  /** The same, ending right before x. */
  right(s: string, x: number, y: number, fg: string, style?: Style): void;
  ground(x: number, y: number, w: number, h: number, bg: string): void;
};

/** Letters that take one cell each, for sure: what nearly all text is made of. */
const PLAIN = /^[ -~\u00b0\u00b7\u2026\u2212\u203a\u2500-\u259f\u25cb\u25cf\u25cc\u2713\u2717]*$/;
/** Each letter with the cells it takes. A mark that belongs onto a letter goes with that. */
function* letters(s: string): Generator<[char: string, width: number]> {
  let held = "";
  let wide = 0;
  for (const char of s) {
    const width = char <= "~" ? 1 : Bun.stringWidth(char);
    if (width === 0) {
      held += char;
      continue;
    }
    if (held && wide) yield [held, wide];
    [held, wide] = [char, width];
  }
  if (held && wide) yield [held, wide];
}
export const widthOf = (s: string): number =>
  PLAIN.test(s) ? s.length : letters(s).reduce((sum, [, width]) => sum + width, 0);

/** Marks without a width, and those that turn the text around them: none of it belongs into a line of ours. */
const ODD = /\p{Cf}|\p{Variation_Selector}|\p{Regional_Indicator}|\p{Emoji_Modifier}/gu;
/** One line, whatever somebody typed, and nothing in it that a terminal would obey. */
export const clean = (s: string): string =>
  Bun.stripANSI(s)
    .toWellFormed()
    .replace(/[\s\p{Cc}]+/gu, " ")
    .replace(ODD, "")
    .trim();
/** A line that a program printed: its spaces stay, and of one that was written over again and again, as progress is, the last. */
export function plain(s: string): string {
  let last = "";
  for (let end = s.length; end > 0 && !last.trim(); ) {
    const from = s.lastIndexOf("\r", end - 1) + 1;
    if (from < end) last = Bun.stripANSI(s.slice(from, Math.min(end, from + 4000))).toWellFormed();
    end = from - 1;
  }
  return last.replaceAll("\t", "  ").replace(/\p{Cc}/gu, "").replace(ODD, "").trimEnd(); // biome-ignore format: one after the other
}
/** At most this many cells wide, with `…` where it was cut. */
export function cut(line: string, width: number): string {
  if (width < 1) return "";
  if (PLAIN.test(line)) return line.length <= width ? line : `${line.slice(0, width - 1)}…`;
  if (widthOf(line) <= width) return line;
  let [some, used] = ["", 0];
  for (const [char, wide] of letters(line)) {
    if (used + wide > width - 1) break;
    some += char;
    used += wide;
  }
  return `${some}…`;
}
/** Exactly this many cells wide, cleaned: cut, or filled up with spaces. */
export function fit(s: string, width: number): string {
  if (width < 1) return "";
  const line = cut(clean(s.length > 4000 ? s.slice(0, 4000) : s), width);
  return line + " ".repeat(width - widthOf(line));
}

const BARS = " ▁▂▃▄▅▆▇█";
/** How high a share of 1 is, in one cell. Whatever isn't nothing is seen. */
export const bar = (share: number): string =>
  share > 0 ? BARS[Math.min(8, Math.max(1, Math.round(share * 8)))]! : " ";

/** "44 s", "3 min 45 s", "1 h 5 min", "3 days", or short: "44s", "3m 45s", "1h 5m". */
export function spell(ms: number, short = false): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const [sec, min, hour] = short ? ["s", "m", "h"] : [" s", " min", " h"];
  if (s < 60) return `${s}${sec}`;
  if (s < 3600) return `${Math.floor(s / 60)}${min} ${s % 60}${sec}`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}${hour} ${Math.floor((s % 3600) / 60)}${min}`;
  return `${Math.round(s / 86_400)} days`;
}

/** Time in the fewest letters: "44m", "5.9h", "120h". */
export function brief(ms: number): string {
  const [minutes, hours] = [Math.round(ms / 60_000), ms / 3_600_000];
  if (minutes < 60) return ms < 60_000 ? "<1m" : `${minutes}m`;
  return hours >= 9.95 ? `${Math.round(hours)}h` : `${hours.toFixed(1)}h`;
}
/** "4.9 GB", or "3 MB" where that would be nought. */
export const memory = (bytes: number): string =>
  bytes < 0.095 * 2 ** 30 ? `${Math.max(1, Math.round(bytes / 2 ** 20))} MB` : `${(bytes / 2 ** 30).toFixed(1)} GB`;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (n: number) => String(n).padStart(2, "0");
/** "16:20", by the laptop's clock. */
export const hhmm = (at: number): string => `${two(new Date(at).getHours())}:${two(new Date(at).getMinutes())}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Jan". */
export const monthOf = (at: number): string => MONTHS[new Date(at).getMonth()]!;
/** "Tue". */
export const weekday = (at: number): string => DAYS[new Date(at).getDay()]!;
/** "Tue 12", or "Tue  5". */
export const dayName = (at: number): string => `${weekday(at)} ${String(new Date(at).getDate()).padStart(2)}`;

export type Cells = Sheet & {
  at(x: number, y: number): Cell;
  /** Empty again, on the page's own black. */
  clear(): void;
  /** What is written on it, line by line, each as wide as the sheet. */
  lines(): string[];
  /** Each line as pieces that look the same, for whoever brings it onto a screen. A letter that may not take the width it should
   * is a piece of its own, so that nothing after it is moved. */
  pieces(use: (s: string, x: number, y: number, cell: Cell) => void): void;
};
export function makeSheet(width: number, height: number): Cells {
  const size = width * height;
  const char = Array<string>(size).fill(" ");
  const fg = Array<string>(size).fill(C.ink);
  const bg = Array<string>(size).fill(C.page);
  const bold = Array<boolean>(size).fill(false);
  const link = Array<boolean>(size).fill(false);
  /** Takes away what is in a cell, all of a letter that is two wide. */
  const empty = (i: number) => {
    if (char[i] === "" && i > 0) char[i - 1] = " ";
    if (char[i + 1] === "" && i + 1 < size) char[i + 1] = " ";
    char[i] = " ";
  };
  const put = (letter: string, wide: number, x: number, y: number, color: string, style: Style) => {
    for (let q = x; q < x + wide; q++) {
      const i = y * width + q;
      if (q < 0 || q >= width) continue;
      if (style.bg) bg[i] = style.bg;
      if (letter === " " || x < 0 || x + wide > width) continue;
      empty(i);
      [char[i], fg[i], bold[i], link[i]] = [q === x ? letter : "", color, style.bold ?? false, style.link ?? false];
    }
  };
  const self: Cells = {
    ...{ width, height },
    text(s, x, y, color, style = {}) {
      if (y < 0 || y >= height || x >= width) return;
      let at = x;
      if (PLAIN.test(s)) for (let i = 0; i < s.length && at < width; i++) put(s[i]!, 1, at++, y, color, style);
      else
        for (const [letter, wide] of letters(s)) {
          if (at >= width) break;
          put(letter, wide, at, y, color, style);
          at += wide;
        }
    },
    right: (s, x, y, color, style) => self.text(s, x - widthOf(s), y, color, style),
    ground(x, y, w, h, color) {
      for (let row = Math.max(0, y); row < Math.min(height, y + h); row++)
        bg.fill(color, row * width + Math.max(0, x), row * width + Math.max(0, Math.min(width, x + w)));
    },
    at(x, y) {
      const i = y * width + x;
      return { char: char[i]!, fg: fg[i]!, bg: bg[i]!, bold: bold[i]!, link: link[i]! };
    },
    clear() {
      char.fill(" ");
      fg.fill(C.ink);
      bg.fill(C.page);
      bold.fill(false);
      link.fill(false);
    },
    lines: () => Array.from({ length: height }, (_, y) => char.slice(y * width, (y + 1) * width).join("")),
    pieces(use) {
      const isOdd = (i: number) => char[i]!.length !== 1 || !PLAIN.test(char[i]!);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; ) {
          const i = y * width + x;
          let end = x + 1;
          if (isOdd(i)) while (end < width && char[y * width + end] === "") end++;
          else
            for (let k = i + 1; end < width && !isOdd(k); k++, end++) {
              if (bg[k] !== bg[i]) break;
              const isLike = fg[k] === fg[i] && bold[k] === bold[i] && link[k] === link[i];
              if (char[k] !== " " && char[i] !== " " && !isLike) break;
              if ((char[k] === " ") !== (char[i] === " ")) break;
            }
          use(char.slice(i, i + end - x).join(""), x, y, self.at(x, y));
          x = end;
        }
    },
  };
  return self;
}
