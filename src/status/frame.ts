import { C, heat } from "./colors.ts";
import { clean, cut, type Sheet, widthOf } from "./sheet.ts";
import { SCREENS, type Spot, type View } from "./view.ts";

/** How far everything stays from the left and right edge. */
export const EDGE = 4;

export type Month = { spent: number; limit: number; account?: string };
const whole = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** The screens' names, and what this month has cost: of several accounts the one nearest its limit. */
export function drawFrame(s: Sheet, v: View, month: Month[], _now: number): Spot[] {
  let x = EDGE;
  const spots = SCREENS.map(([screen, name]): Spot => {
    const isOpen = screen === v.screen;
    const at = x;
    x += name.length + 3;
    s.text(name, at, 1, isOpen ? C.ink : C.dim, { bold: isOpen });
    if (isOpen) s.text("▔".repeat(name.length), at, 2, heat(0.68));
    return { x: at, y: 1, w: name.length, h: 2, is: { tab: screen } };
  });
  const share = (m: Month) => (m.limit > 0 ? m.spent / m.limit : 0);
  const nearest = month.toSorted((a, b) => share(b) - share(a))[0];
  if (!nearest) return spots;
  const whose = month.length > 1 && nearest.account ? ` (${nearest.account})` : "";
  const money = `$${nearest.spent.toFixed(2)} of ${whole(nearest.limit)} this month${whose}`;
  const end = s.width - EDGE;
  const wide = widthOf(money);
  const used = Math.round(Math.min(1, share(nearest)) * wide);
  s.right(money, end, 1, C.soft);
  s.text("▔".repeat(used), end - wide, 2, heat(0.62));
  s.text("▔".repeat(wide - used), end - wide + used, 2, C.hairline);
  return spots;
}

/** What can be pressed, at the foot. The last of them is the way out: it is always there. */
export function drawKeys(s: Sheet, keys: [key: string, what: string][]): void {
  const wide = ([key, what]: [string, string]) => widthOf(key) + 1 + widthOf(what);
  const last = keys.at(-1);
  if (!last) return;
  let x = EDGE;
  const put = (k: [string, string]) => {
    s.text(k[0], x, s.height - 2, C.ink);
    s.text(k[1], x + widthOf(k[0]) + 1, s.height - 2, C.dim);
    x += wide(k) + 3;
  };
  for (const k of keys.slice(0, -1)) {
    if (x + wide(k) + 3 + wide(last) > s.width - EDGE) break;
    put(k);
  }
  put(last);
}

/** How long what came of something stays at the foot, in ms. */
const SAID = 6000;
/** The last line: a question that waits for a `y`, or what came of the last one, or the keys. */
export function drawFoot(s: Sheet, v: View, keys: [key: string, what: string][], now: number): void {
  const y = s.height - 2;
  const wide = s.width - 2 * EDGE;
  if (v.asking) {
    const answer = v.asking.what === "stop" ? "y stops it" : "y deletes it";
    const rest = "any other key goes back";
    const text = cut(clean(v.asking.text), wide - answer.length - 2);
    s.text(text, EDGE, y, C.ink, { bold: true });
    s.text(answer, EDGE + widthOf(text) + 2, y, C.bad);
    const at = EDGE + widthOf(text) + 2 + answer.length + 3;
    if (at + rest.length <= s.width - EDGE) s.text(rest, at, y, C.dim);
  } else if (v.said && now - v.said.at < SAID) s.text(cut(clean(v.said.text), wide), EDGE, y, C.ink);
  else drawKeys(s, keys);
}
