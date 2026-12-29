import "./browser.ts";
import { whileSeen } from "../lib/seen.ts";
import { ask, QUESTIONS } from "./ask.ts";

const caught = document.querySelector(".caught")!;
whileSeen(caught, () => {
  caught.classList.add("goes");
  return () => caught.classList.remove("goes");
});

const root = document.querySelector<HTMLElement>("#try")!;
const find = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
const input = find<HTMLInputElement>("input");
const steps = [...root.querySelectorAll<HTMLElement>("[data-step]")];
const facts = { ms: 90_000 as number | null, up: true };

function answer(): void {
  const a = ask(input.value, facts);
  for (const [i, step] of steps.entries()) {
    const row = a.rows[i];
    step.dataset.step = row ? (row.stops ? "stops" : "goes") : "unasked";
    step.querySelector("b")!.textContent = QUESTIONS[i]!;
    step.querySelector("span")!.textContent = row ? `${row.answer}.` : "";
  }
  find("[data-verdict]").textContent = a.verdict;
  find("[data-answer]").dataset.answer = a.there ? "there" : "here";
  find("[data-typed]").textContent = a.typed;
  find("[data-why]").textContent = a.why.join("\n");
  find("[data-said]").hidden = a.why.length === 0;
}
input.addEventListener("input", answer);
find("form").addEventListener("submit", (e) => e.preventDefault());
root.addEventListener("click", (e) => {
  const button = (e.target as HTMLElement).closest("button");
  if (!button) return;
  const { line, ms, up } = button.dataset;
  if (line !== undefined) input.value = line;
  if (ms !== undefined) facts.ms = ms === "" ? null : Number(ms);
  if (up !== undefined) facts.up = up === "yes";
  if (line === undefined)
    for (const other of button.parentElement!.children) other.setAttribute("aria-pressed", String(other === button));
  answer();
});
// (a browser that comes back to the page may have kept what was typed)
answer();
