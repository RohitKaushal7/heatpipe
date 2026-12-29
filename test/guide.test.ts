import { expect, test } from "bun:test";
import path from "node:path";
import { tempDir } from "./fixtures.ts";
import { screenOf } from "./screen.ts";

/** The questions of guide-program.ts in a terminal, and what it says it was answered. */
async function ask(what: string[], o: { cols?: number; env?: Record<string, string> } = {}) {
  const cols = o.cols ?? 101;
  const file = path.join(await tempDir(), "got.json");
  let seen = "";
  const { NO_COLOR: _, ...env } = process.env;
  const proc = Bun.spawn([process.execPath, `${import.meta.dir}/guide-program.ts`, ...what], {
    env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor", GOT: file, ...o.env },
    terminal: {
      ...{ cols, rows: 33 },
      data(_t, bytes) {
        seen += Buffer.from(bytes).toString();
      },
    },
  });
  const self = {
    raw: () => seen,
    screen: async () => (await screenOf(seen, cols)).join("\n"),
    async until(text: string) {
      for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(20))
        if ((await self.screen()).includes(text)) return;
      throw new Error(`"${text}" never came:\n${await self.screen()}`);
    },
    type: (text: string) => void proc.terminal!.write(text),
    async end() {
      const code = await proc.exited;
      return { code, got: (await Bun.file(file).exists()) ? await Bun.file(file).json() : null };
    },
  };
  return self;
}
const [UP, DOWN, LEFT, BACK] = ["\x1b[A", "\x1b[B", "\x1b[D", "\x7f"];

test.concurrent("choosing: the arrows move, Enter takes it, and one line is left of the question", async () => {
  const t = await ask(["choose", "yes"]);
  await t.until("› Second");
  t.type(DOWN);
  await t.until("› Third");
  t.type(UP + UP);
  await t.until("› First");
  t.type("\r");
  await t.until("Really?");
  expect(await t.screen()).toContain(" ●  Runs at   a   that one\n │\n ●  Really?");
  expect(await t.screen()).not.toContain("Second");
  t.type("n");
  expect(await t.end()).toEqual({ code: 0, got: { choose: "a", yes: false } });
  expect((await t.screen()).split("\n").slice(1)).toEqual([
    ...[" ●  heatpipe set up a test", " │", " ●  Runs at   a   that one", " │", " ●  Really    no", " │"],
  ]);
});

test.concurrent("yes by Enter, and no by the arrows", async () => {
  const t = await ask(["yes", "yes"]);
  await t.until("› Yes");
  t.type("\r");
  await t.until("Really    yes");
  t.type(`${LEFT}\r`);
  expect((await t.end()).got).toEqual({ yes: false });
});

test.concurrent("typing: what is there already goes when something else is typed, and stays when it is changed", async () => {
  const plain = await ask(["type"]);
  await plain.until("$ 50");
  plain.type("\r");
  expect((await plain.end()).got).toEqual({ type: "50" });
  const other = await ask(["type"]);
  await other.until("$ 50");
  other.type("70");
  await other.until("is 140 twice");
  other.type("\r");
  expect((await other.end()).got).toEqual({ type: "70" });
  const changed = await ask(["type"]);
  await changed.until("$ 50");
  changed.type(`${BACK}5\r`);
  expect((await changed.end()).got).toEqual({ type: "55" });
});

test.concurrent("a wrong answer is said, and asked for again; a key held with Ctrl ends it", async () => {
  const t = await ask(["type"]);
  await t.until("$ 50");
  t.type("many\r");
  await t.until("That has to be a number.");
  t.type("\x05");
  expect((await t.end()).got).toEqual({ type: "edited" });
});

test.concurrent("a secret is never on the screen", async () => {
  const t = await ask(["hidden"]);
  await t.until("Token?");
  t.type("a-secret");
  await t.until("••••••••");
  t.type("\r");
  expect((await t.end()).got).toEqual({ hidden: "a-secret" });
  expect(t.raw()).not.toContain("a-secret");
});

test.concurrent("a paste that holds the letters of the keys is a paste, and what comes after it is no answer", async () => {
  const t = await ask(["paste", "yes"]);
  await t.until("so far: nothing");
  t.type("o");
  await Bun.sleep(200);
  t.type("some=stuff\r");
  await t.until("so far: something");
  t.type("more=os\rend=1\rno@shell:~$ ");
  await t.until("Really?");
  await Bun.sleep(300);
  expect(await t.screen()).toContain("› Yes");
  t.type("\r");
  const { got } = await t.end();
  expect(got).toMatchObject({ opened: 1, yes: true });
  expect(got.paste.text).toBe("some=stuff\nmore=os\nend=1\nno@shell:~$ ");
  const shown = await ask(["paste"]);
  await shown.until("so far: nothing");
  shown.type("s");
  expect((await shown.end()).got.paste).toEqual({ text: "", pressed: "show" });
});

test.concurrent("while it works keys do nothing, and one line is left; what went wrong stays, with a cross", async () => {
  const t = await ask(["working", "yes"]);
  await t.until("one");
  t.type("\r\rn");
  await t.until("Really?");
  await Bun.sleep(200);
  expect(await t.screen()).toContain(" ●  Worked    for a second\n │\n ●  Really?");
  expect(await t.screen()).toContain("› Yes");
  t.type("\r");
  await t.end();
  const broken = await ask(["broken"]);
  await broken.end();
  expect(await broken.screen()).toMatch(/✗ one +0 s\n │ {2}· two/);
});

test.concurrent("Ctrl+C ends it: at a question, and while it works", async () => {
  const t = await ask(["choose"]);
  await t.until("Where?");
  t.type("\x03");
  expect((await t.end()).code).toBe(130);
  expect(await t.screen()).toContain("Stopped.");
  const w = await ask(["working"]);
  await w.until("one");
  w.type("\x03");
  expect((await w.end()).code).toBe(99); // (by whoever works)
});

test.concurrent("in a narrow window nothing runs over the edge, and without colours there are none", async () => {
  const t = await ask(["choose"], { cols: 50, env: { NO_COLOR: "1" } });
  await t.until("› Second");
  const lines = (await t.screen()).split("\n");
  expect(lines.filter((l) => !/^ (●|│)/.test(l) && l !== "")).toEqual([]);
  expect(lines.join("\n")).toContain("about the second");
  expect(lines.join("\n")).not.toContain("about the first");
  t.type("\r");
  await t.end();
  expect(t.raw()).not.toContain("\x1b[38");
  expect(t.raw()).not.toContain("\x1b[1m");
});

test.concurrent("what takes more than a line goes on under its own column, and a long note under its answer", async () => {
  const t = await ask(["long"], { cols: 60 });
  await t.until("› Yes");
  expect(await t.screen()).toContain(
    " │    a label     and what it says, which is longer than\n │                one line of a window as narrow as this\n │                one\n",
  );
  t.type("y");
  await t.end();
  expect((await t.screen()).split("\n").slice(3)).toEqual([
    " ●  Really    yes",
    " │            with a note that is too long to stand beside",
    " │            the answer in it",
    " │",
  ]);
});
