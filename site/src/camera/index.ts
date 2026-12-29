import { isStill, whileSeen } from "../lib/seen.ts";
import { type Painter, painterFor } from "./paint.ts";
import { type Scene, sceneOf } from "./scene.ts";
import { Warmth } from "./warmth.ts";
import { Work } from "./work.ts";

const hero = document.querySelector<HTMLElement>("#hero")!;
const find = <T extends Element = HTMLElement>(s: string) => hero.querySelector<T>(s)!;
const [on, off] = [find<HTMLButtonElement>("[data-route=on]"), find<HTMLButtonElement>("[data-route=off]")];
const [spot, laptopSays, machineSays, jobs] = [
  ...[find("[data-spot]"), find("[data-laptop]"), find("[data-machine]"), find("[data-jobs]")],
] as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];

const work = new Work();
/** None as long as the window has no size to speak of, as in a tab that was opened behind another. */
let scene: Scene | undefined;
let warmth: Warmth;
let painter: Painter;
let finger: { x: number; y: number } | null = null;
/** How long it is hot before it switches itself, once, in seconds. */
let untilSwitch = 2.4;

const put = (e: HTMLElement, at: { x: number; y: number }) => {
  e.style.left = `${at.x}px`;
  e.style.top = `${at.y}px`;
  e.hidden = false;
};
function say(): void {
  find("[data-degrees]").textContent = `${work.degrees}°`;
  const { isRouted } = work;
  find("[data-name]").textContent = isRouted ? "16-core machine" : "no machine";
  find("[data-busy]").textContent = isRouted ? `${work.busy} cores busy` : "$0.00 an hour";
  const rows = work.jobs.map((j) => [j.name, isRouted ? `${j.count} cores` : "on laptop"]);
  const text = rows.flat().join();
  if (jobs.dataset.says === text) return;
  jobs.dataset.says = text;
  jobs.replaceChildren(
    ...rows.flatMap(([name, does]) => {
      const [b, span] = [document.createElement("b"), document.createElement("span")];
      b.textContent = name!;
      span.textContent = does!;
      return [b, span];
    }),
  );
}

/** Works everything out for this size of the window. */
function fit(): void {
  const { width, height, top } = hero.getBoundingClientRect();
  if (width < 200 || height < 200) return;
  const ends = (s: string) => find(s).getBoundingClientRect().bottom - top;
  const gutter = find("[data-text]").getBoundingClientRect().left;
  const lineEnds = find("[data-last]").getBoundingClientRect().right;
  scene = sceneOf(Math.round(width), Math.round(height), {
    gutter,
    switchEnds: ends("[data-switch]"),
    textEnds: ends("[data-text]"),
    lineEnds,
  });
  warmth = new Warmth(scene);
  warmth.settle(work);
  painter.fit(scene, warmth);
  put(spot, scene.chip);
  put(laptopSays, scene.laptopSays);
  put(machineSays, scene.machineSays);
  if (scene.jobs) put(jobs, scene.jobs);
  else jobs.hidden = true;
  painter.paint(warmth);
  say();
}
function goOn(seconds: number, dt = 1 / 30): void {
  if (!scene) return;
  for (let t = 0; t < seconds; t += dt) work.step(dt);
  warmth.settle(work);
  painter.paint(warmth);
  say();
}

function route(isOn: boolean): void {
  untilSwitch = Number.POSITIVE_INFINITY;
  work.route(isOn);
  on.setAttribute("aria-pressed", String(isOn));
  off.setAttribute("aria-pressed", String(!isOn));
  if (isStill()) goOn(8);
}
on.addEventListener("click", () => route(true));
off.addEventListener("click", () => route(false));

hero.addEventListener("pointermove", (e) => {
  const box = hero.getBoundingClientRect();
  finger = { x: e.clientX - box.left, y: e.clientY - box.top };
});
for (const what of ["pointerleave", "pointercancel"]) hero.addEventListener(what, () => (finger = null));
document.addEventListener("keydown", (e) => {
  if ((e.target as Element).matches?.("input, textarea")) return;
  const name = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const key = scene?.keys.find((k) => k.key === name);
  if (scene && key) warmth.touch(key.x + key.w / 2, key.y + key.h / 2, scene.pitch * 0.36, 0.75, 0.98);
});

function run(): () => void {
  let last = performance.now();
  let sinceSaid = 0;
  let id = requestAnimationFrame(function frame(t) {
    id = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (t - last) / 1000);
    last = t;
    if (!scene) return;
    untilSwitch -= dt;
    if (untilSwitch <= 0) route(true);
    work.step(dt);
    warmth.step(dt, work);
    if (finger) warmth.touch(finger.x, finger.y, scene.isTall ? 16 : 22, dt * 3.2, 0.66);
    painter.paint(warmth);
    sinceSaid += dt;
    if (sinceSaid < 0.12) return;
    sinceSaid = 0;
    say();
  });
  return () => cancelAnimationFrame(id);
}

// The keys carry letters, so the font has to be there. If it doesn't come, any other does.
const font = document.fonts.load('500 16px "Host Grotesk Variable"').catch(() => []);
await Promise.race([font, new Promise((done) => setTimeout(done, 1500))]);
painter = painterFor(find<HTMLCanvasElement>("canvas"));
for (let t = 0; t < 2; t += 1 / 30) work.step(1 / 30);
fit();
if (isStill()) route(true);
whileSeen(hero, run);
new ResizeObserver(() => {
  const { width, height } = hero.getBoundingClientRect();
  if (Math.round(width) !== scene?.w || Math.round(height) !== scene.h) fit();
}).observe(hero);
