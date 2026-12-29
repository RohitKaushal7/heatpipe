import { openSync } from "node:fs";
import { ReadStream } from "node:tty";
import { isCancel, Prompt, SelectPrompt, settings, TextPrompt } from "@clack/core";
import { C, heat } from "../status/colors.ts";

// How heatpipe asks a person: one question after the other, in their own terminal, where it stays to be read again. What is answered
// shrinks to a line. The line on the left gets warmer with every answer. Clack does the keys and the drawing again; the look is ours, by
// the colours of DESIGN.md. Nobody but a person sees any of this: without a terminal there is no guide.

type Paint = (text: string) => string;
/** What a settled question leaves: what it was about, the answer, and what else there is to say. */
export type Settled = [what: string, answer: string, more?: string];
type Row<T> = {
  value: T;
  name: string;
  price?: string;
  about?: string /** Drawn after it, by whether it is chosen. */;
  mark?: (on: boolean) => string;
};
type Question = { title: string; about?: string[] };
export type Working = {
  /** What is being done now. What was before is done. */
  begin(what: string, about?: string): void;
  /** What there is to say about it. */
  say(about: string): void;
  /** All of it is over. With `settled` only that is left, and with null nothing. Without, it stays as it is, with a cross at what it
   * stopped at. */
  end(settled?: Settled | null): void;
};
export type Guide = ReturnType<typeof makeGuide>;

/** Null without a terminal: an agent, a pipe, cron. `past`: stdin is something else, so the terminal itself is opened. `stopped` is said
 * when somebody presses Ctrl+C at a question. */
export function openGuide(o: { past?: boolean; stopped?: string } = {}): Guide | null {
  if (!process.stderr.isTTY || !(o.past || process.stdin.isTTY)) return null;
  const input = o.past ? new ReadStream(openSync("/dev/tty", "r")) : process.stdin;
  return makeGuide(input, o.stopped ?? "Stopped. Nothing was changed.");
}

const hasColor = () => !process.env.NO_COLOR && process.env.TERM !== "dumb";
const isFull = () => /truecolor|24bit/.test(process.env.COLORTERM ?? "");
const paint =
  (hex: string): Paint =>
  (text) =>
    hasColor() ? `${Bun.color(hex, isFull() ? "ansi-16m" : "ansi-256")}${text}\x1b[39m` : text;
const [ink, soft, dim, good, bad, wire] = [C.ink, C.soft, C.dim, C.good, C.bad, C.wire].map(paint) as [
  ...[Paint, Paint, Paint, Paint, Paint, Paint],
];
const lit = paint(heat(0.88));
const bold: Paint = (text) => (hasColor() ? `\x1b[1m${text}\x1b[22m` : text);
/** For whoever writes what a question says. */
export const words = { ink, soft, dim, good, bad, lit, bold };
/** So many cores, two to a square, warm if they are the ones chosen. */
export const cores = (cpus: number, on: boolean): string => {
  const all = Array.from({ length: Math.ceil(cpus / 2) }, (_, i) => i);
  return on ? all.map((i) => paint(heat(0.45 + (0.5 * i) / 12))("■")).join("") : wire("■".repeat(all.length));
};
/** `[["o", "open it"], …]` */
const keys = (...all: [key: string, does: string][]) =>
  all.map(([key, does]) => `${soft(key)} ${dim(does)}`).join("   ");

const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const LEFT = 4; // (what the line on the left takes)

function makeGuide(input: NodeJS.ReadStream, stopped: string) {
  const output = process.stderr;
  settings.aliases.delete("escape"); // (too easily pressed to throw away what was answered)
  const width = () => Math.max(30, Math.min(output.columns || 80, 120) - LEFT - 1);
  const put = (text: string) => void output.write(text);

  /** How far it has got. */
  let at = 0;
  const warm = (n: number) => Math.min(1, 0.42 + n * 0.075);
  const dot = (color: Paint = paint(heat(warm(at)))) => ` ${color("●")}  `;
  const side = () => ` ${paint(heat(warm(at) * 0.78))("│")}`;
  /** In as many lines as it takes. After a label, a number or a space at its start, they all begin under what comes after that. */
  const wrapped = (line: string): string[] => {
    if (line.includes("\n")) return line.split("\n").flatMap(wrapped);
    if (Bun.stringWidth(line) <= width()) return [line];
    const before = Bun.stripANSI(line).match(/^\s*\S+(?: \S+)*? {2,}|^ +/)?.[0].length ?? 0;
    const hang = before > width() / 2 ? 0 : before;
    const rest = Bun.wrapAnsi(Bun.sliceAnsi(line, hang), width() - hang, { hard: true, trim: true }).split("\n");
    return rest.map((l, i) => (i === 0 ? Bun.sliceAnsi(line, 0, hang) : " ".repeat(hang)) + l);
  };
  const body = (lines: string[]) =>
    lines.flatMap((line) => (line === "" ? [side()] : wrapped(line).map((l) => `${side()}  ${l}`))).join("\n");
  /** A dot and what comes after it, however long that is. */
  const headed = (line: string, color?: Paint) =>
    wrapped(line)
      .map((l, i) => (i === 0 ? dot(color) : `${side()}  `) + l)
      .join("\n");
  const frame = (q: Question, lines: string[]) =>
    [
      headed(bold(ink(q.title))),
      body(["", ...(q.about?.length ? [...q.about.map((l) => soft(l)), ""] : []), ...lines]),
    ].join("\n");
  function settle([what, answer, more]: Settled): void {
    const said = `${soft(what.padEnd(9))} ${ink(answer)}`;
    const isOne = Bun.stringWidth(`${said}   ${more ?? ""}`) <= width();
    if (!more || isOne) put(`${headed(`${said}${more ? `   ${dim(more)}` : ""}`)}\n`);
    else put(`${headed(said)}\n${body([`${" ".repeat(10)}${dim(more)}`])}\n`);
    put(`${side()}\n`);
    at++;
  }
  /** What was asked goes from the screen, and `settled` takes its place, unless there is more to find out first. */
  async function ask<T>(prompt: Prompt<T>): Promise<T> {
    const got = await prompt.prompt();
    if (isCancel(got)) {
      put(`${dot(bad)}${soft(stopped)}\n\n`);
      process.exit(130);
    }
    put("\x1b[1A\r\x1b[J"); // (it leaves an empty line)
    return got as T;
  }
  const io = { input, output };
  /** Ends a prompt from outside of a key press. */
  const nudge = () => void input.emit("keypress", "", { name: "nudge", ctrl: false, meta: false, shift: false });

  const self = {
    settle,
    /** The first line: what all this is for. */
    begin(what: string): void {
      put(`\n${dot()}${bold(ink("heatpipe"))} ${soft("set up")} ${ink(what)}\n${side()}\n`);
      at++;
    },
    /** Something to know, that needs no answer. */
    note(text: string): void {
      put(`${body([soft(text)])}\n${side()}\n`);
    },
    /** It can't go on. */
    failed(message: string): void {
      const [first = "", ...rest] = message.split("\n").flatMap(wrapped);
      put(`${dot(bad)}${ink(first)}\n${rest.map((l) => `    ${soft(l)}\n`).join("")}\n`);
    },
    /** By Ctrl+C, somewhere else than at a question. */
    stopped(): void {
      put(`${dot(bad)}${soft(stopped)}\n\n`);
    },

    async choose<T>(q: Question & { rows: Row<T>[]; first?: T; settled?: (value: T) => Settled }): Promise<T> {
      const longest = (of: (r: Row<T>) => string | undefined) =>
        Math.max(0, ...q.rows.map((r) => (of(r) ?? "").length));
      const [name, price] = [longest((r) => r.name) + 3, longest((r) => r.price) + 3];
      const isWide = 2 + name + price + longest((r) => r.about) <= width();
      const value = await ask(
        new SelectPrompt({
          ...io,
          options: q.rows as (Row<T> & { value: T })[],
          initialValue: q.first,
          render() {
            if (this.state === "submit") return "";
            const rows = q.rows.map((r, i) => {
              const on = i === this.cursor;
              const parts = [
                on ? lit("›") : " ",
                ` ${(on ? (t: string) => bold(ink(t)) : soft)(r.name.padEnd(name))}`,
                (on ? lit : dim)((r.price ?? "").padEnd(price > 3 ? price : 0)),
                r.mark?.(on) ?? "",
                isWide ? (on ? soft : dim)(r.about ?? "") : "",
              ];
              return parts.join("").trimEnd();
            });
            const about = q.rows[this.cursor]!.about;
            const below = isWide || !about ? [] : ["", soft(about)];
            return frame(q, [...rows, ...below, "", keys(["↑↓", "choose"], ["Enter", "continue"])]);
          },
        }) as Prompt<T>,
      );
      if (q.settled) settle(q.settled(value));
      return value;
    },

    async yes(q: Question & { settled?: (yes: boolean) => Settled }): Promise<boolean> {
      const options = [
        { value: true, name: "Yes" },
        { value: false, name: "No" },
      ];
      const prompt = new SelectPrompt({
        ...{ ...io, options },
        render() {
          if (this.state === "submit") return "";
          const both = options.map(({ name }, i) =>
            i === this.cursor ? `${lit("›")} ${bold(ink(name))}` : `  ${dim(name)}`,
          );
          return frame(q, [both.join("   "), "", keys(["←→", "choose"], ["y n", "answer"], ["Enter", "continue"])]);
        },
      });
      prompt.on("key", (char) => {
        if (char !== "y" && char !== "n") return;
        prompt.value = char === "y";
        prompt.state = "submit";
      });
      const yes = (await ask(prompt as Prompt<boolean>)) as boolean;
      if (q.settled) settle(q.settled(yes));
      return yes;
    },

    /** A line of text. `first` is there already, and goes as soon as something else is typed. `press` are keys held with Ctrl: what one
     * returns ends the question, if anything. */
    async type(
      q: Question & {
        first?: string;
        /** Before and after what is typed. */
        label?: string;
        beside?: (typed: string) => string;
        hidden?: boolean;
        /** What is wrong with it, if anything. */
        wrong?: (typed: string) => string | null;
        /** What was wrong with the answer before this one. */
        problem?: string | null;
        press?: { key: string; does: string; run: () => string | undefined }[];
        enter?: string;
        settled?: (typed: string) => Settled;
      },
    ): Promise<string> {
      let problem = q.problem ?? "";
      let isUntouched = Boolean(q.first);
      const prompt = new TextPrompt({
        ...{ ...io, initialUserInput: q.first ?? "" },
        render() {
          if (this.state === "submit") return "";
          const typed = this.userInput;
          const shown = q.hidden ? "•".repeat(Math.min(typed.length, 40)) : this.userInputWithCursor;
          const text = `${q.label ? `${soft(q.label)} ` : ""}${bold(lit(shown))}${q.hidden ? dim("▏") : ""}`;
          const beside = q.beside?.(typed);
          return frame(q, [
            `${text}${beside ? `   ${soft(beside)}` : ""}`,
            ...(problem ? ["", bad(problem)] : []),
            "",
            keys(
              ["Enter", q.enter ?? "continue"],
              ...(q.press ?? []).map((p): [string, string] => [`Ctrl+${p.key.toUpperCase()}`, p.does]),
            ),
          ]);
        },
      });
      let ended: string | undefined;
      prompt.on("key", (char, key) => {
        const pressed = key.ctrl && q.press?.find((p) => p.key === key.name);
        if (pressed) {
          ended = pressed.run();
          if (ended !== undefined) prompt.state = "submit";
          return;
        }
        if (key.name === "return") {
          problem = q.wrong?.(prompt.userInput.trim()) ?? "";
          return;
        }
        problem = "";
        const isText = Boolean(char) && !key.ctrl && !key.meta && char! >= " " && char !== "\x7f";
        if (isUntouched && isText) replace(prompt, key.sequence ?? char!);
        isUntouched = false;
      });
      hold(prompt, () => problem === "");
      const typed = (((await ask(prompt)) as string | undefined) ?? "").trim();
      if (ended !== undefined) return ended;
      if (q.settled) settle(q.settled(typed));
      return typed;
    },

    /** For what is pasted: it goes on until `isDone` says so of all that came, and nothing more comes. `press` are single keys, told from the
     * same letters in a paste by coming alone; what one returns ends it, if anything. */
    async paste(
      q: Question & {
        /** Drawn under what is said, by what has come so far. */
        shown: (text: string) => string[];
        isDone: (text: string) => boolean;
        press: { key: string; does: string; run: () => string | undefined }[];
        /** What came before, if this goes on. */
        text?: string;
      },
    ): Promise<{ text: string; pressed?: string }> {
      let text = q.text ?? "";
      let pressed: string | undefined;
      let quiet: Timer | undefined;
      const prompt = new Pasted({
        ...io,
        render() {
          if (this.state === "submit") return "";
          return frame(q, [...q.shown(text), "", keys(...q.press.map((p): [string, string] => [p.key, p.does]))]);
        },
      });
      const end = () => {
        prompt.state = "submit";
        prompt.value = "";
        nudge();
      };
      let chunk = "";
      prompt.on("key", (char, key) => {
        if (key.name === "nudge" || (key.ctrl && key.name === "c")) return;
        chunk += key.name === "return" || key.name === "enter" ? "\n" : (key.sequence ?? char ?? "");
        clearTimeout(quiet);
        quiet = setTimeout(
          () => {
            const alone = q.press.find((p) => p.key === chunk);
            if (!alone) text += chunk;
            chunk = "";
            if (alone) {
              pressed = alone.run();
              if (pressed !== undefined) end();
            } else if (q.isDone(text)) end();
            else nudge(); // (to be drawn again)
          },
          chunk.length === 1 ? 60 : 250, // (over a slow line a paste can come in pieces)
        );
      });
      await ask(prompt as Prompt<string>);
      return { text, pressed };
    },

    /** Shows what is being done, with how long it takes. Keys do nothing meanwhile, except Ctrl+C. */
    working(title: string, o: { about?: string; steps?: string[] } = {}): Working {
      type Step = { what: string; about?: string; since?: number; took?: number; isBad?: boolean };
      const steps: Step[] = (o.steps ?? []).map((what) => ({ what }));
      const release = muted(input);
      let drawn = 0;
      const spell = (ms: number) => `${Math.floor(ms / 1000)} s`.padStart(6);
      const row = (s: Step, tick: number) => {
        const name = s.what.padEnd(12);
        if (s.took !== undefined) return `${s.isBad ? bad("✗") : good("✓")} ${soft(name)}${dim(spell(s.took))}`;
        if (s.since === undefined) return `${dim("·")} ${dim(name)}`;
        const spin = lit(SPIN[tick % SPIN.length]!);
        return `${spin} ${bold(ink(name))}${lit(spell(performance.now() - s.since))}${s.about ? `   ${soft(s.about)}` : ""}`;
      };
      const draw = () => {
        const tick = Math.floor(performance.now() / 120);
        const about = o.about ? `   ${dim(o.about)}` : "";
        const lines = [
          ...(steps.length === 0
            ? [`${dot()}${soft(title)} ${lit(SPIN[tick % SPIN.length]!)}${about}`]
            : [`${dot()}${bold(ink(title))}${about}`, side(), ...steps.map((s) => `${side()}  ${row(s, tick)}`)]),
          side(),
        ].map((l) => Bun.sliceAnsi(l, 0, (output.columns || 80) - 1)); // (one that wrapped couldn't be drawn over)
        put(`${drawn ? `\x1b[${drawn}A` : ""}\r\x1b[J${lines.join("\n")}\n`);
        drawn = lines.length;
      };
      draw();
      const timer = setInterval(draw, 120);
      const now = () => steps.find((s) => s.since !== undefined && s.took === undefined);
      const close = (isBad = false) => {
        const s = now();
        if (s) Object.assign(s, { took: performance.now() - s.since!, isBad });
      };
      let isOver = false;
      return {
        begin(what, about) {
          const s = steps.find((x) => x.what === what && x.took === undefined);
          if (s && s === now()) return void Object.assign(s, about ? { about } : {});
          close();
          if (s) Object.assign(s, { since: performance.now(), about });
          else steps.push({ what, about, since: performance.now() });
          draw();
        },
        say(about) {
          Object.assign(now() ?? {}, { about });
        },
        end(settled) {
          if (isOver) return;
          isOver = true;
          clearInterval(timer);
          close(settled === undefined);
          draw();
          release();
          if (settled === undefined && steps.length > 0) return;
          put(`\x1b[${drawn}A\r\x1b[J`);
          if (settled) settle(settled);
        },
      };
    },
    /** The same for a single thing that takes a moment. */
    async wait<T>(title: string, what: () => Promise<T>, settled?: (got: T) => Settled | null): Promise<T> {
      const w = self.working(title);
      try {
        const got = await what();
        w.end(settled?.(got) ?? null);
        return got;
      } catch (e) {
        w.end(null);
        throw e;
      }
    },

    /** From here on the terminal belongs to what a command prints. */
    command(line: string): void {
      put(`${dot()}${soft(`$ ${line}`)}\n\n`);
    },
    /** The last lines. */
    over(ok: boolean, what: string, next: string[]): void {
      put(`\n ${ok ? good("✓") : bad("✗")}  ${bold(ink(what))}\n`);
      for (const line of next.flatMap(wrapped)) put(`    ${soft(line)}\n`);
      put("\n");
    },
    close(): void {
      if (input !== process.stdin) input.destroy();
    },
  };
  return self;
}

/** One that takes keys, and doesn't end by Enter. */
class Pasted extends Prompt<string> {
  constructor(o: { input: NodeJS.ReadStream; output: NodeJS.WriteStream; render(this: Pasted): string }) {
    super({ ...o, render: o.render as never }, false);
  }
  protected override _shouldSubmit(): boolean {
    return false;
  }
}

/** Reaches what Clack keeps for prompts of its own. */
type Inside = {
  _clearUserInput(): void;
  _setUserInput(text: string, write?: boolean): void;
  _shouldSubmit(char: string | undefined, key: unknown): boolean;
};
function replace(prompt: TextPrompt, text: string): void {
  const p = prompt as unknown as Inside;
  p._clearUserInput();
  p._setUserInput(text, true);
}
/** Enter only counts if this says so. */
function hold(prompt: TextPrompt, may: () => boolean): void {
  (prompt as unknown as Inside)._shouldSubmit = () => may();
}

/** Swallows keys, so that nobody's Enter lands in the middle of what is drawn or in the next question. Returns what ends that. */
function muted(input: NodeJS.ReadStream): () => void {
  const hear = (bytes: Buffer) => {
    if (bytes.includes(3)) process.emit("SIGINT");
  };
  input.setRawMode?.(true);
  input.on("data", hear);
  input.resume();
  put("\x1b[?25l");
  const restore = () => {
    input.setRawMode?.(false);
    put("\x1b[?25h");
  };
  process.on("exit", restore); // (as after Ctrl+C, when nobody comes back to end this)
  return () => {
    process.off("exit", restore);
    input.off("data", hear);
    input.pause();
    restore();
  };
  function put(text: string) {
    process.stderr.write(text);
  }
}
