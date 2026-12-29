import { isStill } from "../lib/seen.ts";
import { FIRST, MOST, pictureOf, type Side } from "./picture.ts";

const root = document.querySelector<HTMLElement>("#agents")!;
const find = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
const [fewer, more, count, who, sums, tip] = [
  ...[find<HTMLButtonElement>("[data-fewer]"), find<HTMLButtonElement>("[data-more]")],
  ...[find("[data-count]"), find("[data-who]"), find("[data-sums]"), find("[data-tip]")],
] as [HTMLButtonElement, HTMLButtonElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement];
let agents = FIRST;

function draw(panel: HTMLElement, s: Side): void {
  const say = (name: string, text: string) => {
    panel.querySelector(`[data-${name}]`)!.textContent = text;
  };
  say("waiting", s.waiting);
  say("done", s.done);
  say("degrees", s.degrees);
  panel.querySelector("[data-line]")!.setAttribute("d", s.line);
  const plot = panel.querySelector<HTMLElement>("[data-bars]")!;
  plot.style.setProperty("--row", `${100 / agents}%`);
  const lines = [...plot.querySelectorAll<HTMLElement>("[data-row]")];
  for (const [i, line] of lines.entries()) {
    line.hidden = i >= agents;
    if (s.lines[i]) line.style.top = s.lines[i];
  }
  const old = new Map([...plot.querySelectorAll<HTMLElement>("[data-key]")].map((b) => [b.dataset.key!, b]));
  for (const b of s.bars) {
    let bar = old.get(b.key);
    old.delete(b.key);
    if (!bar) {
      bar = document.createElement("i");
      bar.className = "bar new";
      bar.dataset.key = b.key;
      Object.assign(bar.style, { left: b.left, width: b.width, top: b.top });
      plot.append(bar);
      bar.getBoundingClientRect(); // (so that it grows from nothing)
      bar.classList.remove("new");
    }
    Object.assign(bar.style, { left: b.left, width: b.width, top: b.top, background: b.color });
    bar.dataset.says = b.says;
  }
  for (const bar of old.values()) bar.remove();
}

function show(n: number): void {
  agents = Math.min(MOST, Math.max(1, n));
  const p = pictureOf(agents);
  count.textContent = String(agents);
  who.textContent = p.who;
  sums.textContent = p.sums;
  // (a button that is disabled would lose the focus to nowhere)
  fewer.setAttribute("aria-disabled", String(agents === 1));
  more.setAttribute("aria-disabled", String(agents === MOST));
  for (const [i, panel] of [...root.querySelectorAll<HTMLElement>("[data-panel]")].entries()) draw(panel, p.sides[i]!);
}
fewer.addEventListener("click", () => show(agents - 1));
more.addEventListener("click", () => show(agents + 1));

const plots = find("[data-plots]");
const hide = () => {
  tip.hidden = true;
};
const tell = (e: PointerEvent) => {
  const says = (e.target as HTMLElement).dataset.says;
  if (!says) return hide();
  tip.hidden = false;
  tip.textContent = says;
  const box = plots.getBoundingClientRect();
  const [half, x] = [tip.offsetWidth / 2, e.clientX - box.left];
  tip.style.left = `${Math.min(box.width - half - 8, Math.max(half + 8, x))}px`;
  tip.style.top = `${e.clientY - box.top - 14}px`;
};
plots.addEventListener("pointermove", tell);
plots.addEventListener("pointerdown", tell);
plots.addEventListener("pointerleave", hide);

// The first time it is seen, the fifteen minutes go by.
if (!isStill()) {
  plots.classList.add("before");
  new IntersectionObserver(
    ([seen], o) => {
      if (!seen!.isIntersecting) return;
      o.disconnect();
      plots.classList.add("goes");
      plots.classList.remove("before");
    },
    { threshold: 0.3 },
  ).observe(plots);
}
