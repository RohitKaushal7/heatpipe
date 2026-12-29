import { C, heat } from "./colors.ts";
import { clean, cut, type Sheet, widthOf } from "./sheet.ts";
import { SCREENS, type Spot, type View } from "./view.ts";

/** How far everything stays from the left and right edge. */
export const EDGE = 4;

export type Month = { spent: number; limit: number; account?: string };
export const whole = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** What the page has from the daemon is too old to look like now: it is asked every second and hasn't answered for a while, or it
 * is one that is asked twice a minute. */
export const isLate = (d: { heardAt: number; live: boolean }, now: number) =>
  d.heardAt === 0 || now - d.heardAt > (d.live ? 5000 : 35_000);
export const askingAgain = (heardAt: number) => `asking the daemon${heardAt > 0 ? " again" : ""}`;

/** The screens' names, and what this month has cost: of each account, or if there isn't room for all, of the one nearest its limit.
 * Between them, if the screen itself has no place for it, that the daemon doesn't answer. */
export function drawFrame(s: Sheet, v: View, month: Month[], silence: string | null = null): Spot[] {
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
  if (!nearest) {
    if (silence) s.text(cut(silence, s.width - EDGE - x - 2), x + 2, 1, C.cold);
    return spots;
  }
  const amountOf = (m: Month) => `$${m.spent.toFixed(2)} of ${whole(m.limit)}`;
  /** Beneath the money: how much of the limit that is. */
  const line = (m: Month, at: number, wide: number) => {
    const used = Math.round(Math.min(1, share(m)) * wide);
    s.text("▔".repeat(used), at, 2, heat(0.62));
    s.text("▔".repeat(wide - used), at + used, 2, C.hairline);
  };
  const end = s.width - EDGE;
  if (month.length > 1) {
    const title = "this month";
    const wides = month.map((m) => widthOf(`${m.account} ${amountOf(m)}`));
    let at = end - wides.reduce((sum, wide) => sum + 3 + wide, title.length);
    if (x + (silence ? widthOf(silence) + 5 : 0) <= at) {
      if (silence) s.text(silence, x + 2, 1, C.cold);
      s.text(title, at, 1, C.dim);
      at += title.length + 3;
      for (const [i, m] of month.entries()) {
        s.text(m.account ?? "", at, 1, C.dim);
        s.right(amountOf(m), at + wides[i]!, 1, C.soft);
        line(m, at, wides[i]!);
        at += wides[i]! + 3;
      }
      return spots;
    }
  }
  const whose = month.length > 1 && nearest.account ? ` (${nearest.account})` : "";
  const amount = amountOf(nearest);
  // Where there isn't room for both, the money is said in fewer words first, and then the silence. An account's name goes last.
  const [long, short] = [`${amount} this month${whose}`, `${amount}${whose}`];
  const brief = whose ? [`${amount} (${cut(nearest.account ?? "", 9)})`, amount] : [];
  const ways: [text: string, money: string[]][] = silence
    ? [[silence, [long, short]], ["no answer", [long, short, ...brief]]] // biome-ignore format: a table
    : [["", [long, short, ...brief]]];
  const all = ways.flatMap(([text, list]) => list.map((m) => [text, m] as const));
  const [said, money] = all.find(([text, m]) => x + (text ? widthOf(text) + 5 : 0) <= end - widthOf(m)) ?? ["", amount];
  s.text(said, x + 2, 1, C.cold);
  const wide = widthOf(money);
  s.right(money, end, 1, C.soft);
  line(nearest, end - wide, wide);
  return spots;
}

/** What can be pressed, at the foot. The last of them is the way out: it is always there. */
export function drawKeys(s: Sheet, keys: [key: string, what: string][], from = EDGE): void {
  const wide = ([key, what]: [string, string]) => widthOf(key) + 1 + widthOf(what);
  const last = keys.at(-1);
  if (!last || from + wide(last) > s.width - EDGE) return;
  let x = from;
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
export const isSaid = (v: View, now: number): boolean =>
  v.said !== null && (v.said.goesOn === true || now - v.said.at < SAID);
/** The last line: a question that waits for a `y`, or what came of the last one, or the keys. */
export function drawFoot(s: Sheet, v: View, keys: [key: string, what: string][], now: number): void {
  const y = s.height - 2;
  const wide = s.width - 2 * EDGE;
  if (v.asking) {
    const answer = v.asking.what === "stop" ? "y stops it" : "y deletes it";
    const rest = "any other key cancels";
    const text = cut(clean(v.asking.text), wide - answer.length - 2);
    s.text(text, EDGE, y, C.ink, { bold: true });
    s.text(answer, EDGE + widthOf(text) + 2, y, C.bad);
    const at = EDGE + widthOf(text) + 2 + answer.length + 3;
    if (at + rest.length <= s.width - EDGE) s.text(rest, at, y, C.dim);
  } else if (v.said && isSaid(v, now)) {
    const text = cut(clean(v.said.text), wide);
    s.text(text, EDGE, y, C.ink);
    if (v.said.goesOn) drawKeys(s, keys, EDGE + widthOf(text) + 3);
  } else drawKeys(s, keys);
}
