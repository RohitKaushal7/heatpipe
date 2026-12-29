// Two copies of a file, each with git's fingerprint of it, as 40 bars for its 40 digits. What is typed on one side arrives on the
// other a moment later, and only then are they the same.

const root = document.querySelector<HTMLElement>("#same")!;
const mine = root.querySelector("textarea")!;
const theirs = root.querySelector<HTMLElement>("[data-theirs]")!;
const verdict = root.querySelector<HTMLElement>("[data-verdict]")!;
const [left, right] = [...root.querySelectorAll<HTMLElement>("[data-bars]")] as [HTMLElement, HTMLElement];
/** Longer than it takes, so that it can be seen. */
const ON_ITS_WAY = 700;

/** What `git hash-object` says of a file with this text. */
async function fingerprint(text: string): Promise<number[]> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array([...head, ...body]);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-1", all))].flatMap((byte) => [byte >> 4, byte & 15]);
}
const draw = (bars: HTMLElement, digits: number[], other: number[]) => {
  for (const [i, bar] of [...bars.children].entries()) {
    (bar as HTMLElement).style.setProperty("--digit", String(digits[i]));
    bar.toggleAttribute("data-differs", digits[i] !== other[i]);
  }
};

let arrives: ReturnType<typeof setTimeout> | undefined;
let asked = 0;
async function look(): Promise<void> {
  const turn = ++asked;
  const [here, there] = await Promise.all([fingerprint(mine.value), fingerprint(theirs.textContent!)]);
  if (turn !== asked) return; // (something was typed meanwhile)
  const isSame = mine.value === theirs.textContent;
  draw(left, here, here);
  draw(right, there, here);
  verdict.textContent = verdict.dataset[isSame ? "same" : "differs"]!;
  clearTimeout(arrives);
  if (isSame) return;
  arrives = setTimeout(() => {
    theirs.textContent = mine.value;
    void look();
  }, ON_ITS_WAY);
}
// (a browser has this only for pages that came over https)
if (globalThis.crypto?.subtle) {
  mine.readOnly = false;
  mine.addEventListener("input", look);
  if (mine.value !== theirs.textContent) void look();
}
