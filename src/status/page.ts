import { createCliRenderer, FrameBufferRenderable, RGBA, TextAttributes } from "@opentui/core";
import type { Status } from "../laptop/messages.ts";
import { C } from "./colors.ts";
import { type Drawer, makeDrawer, type Shown } from "./draw.ts";
import { EDGE } from "./frame.ts";
import { dayStarts, gist } from "./past.ts";
import { type Cells, clean, cut, makeSheet } from "./sheet.ts";
import { fromDaemon, type Source } from "./source.ts";
import { firstView, type Key, press, type Spot } from "./view.ts";
import { monthStart } from "./views.ts";

// The only file that knows OpenTUI: it asks, draws, listens and leaves. What a screen looks like is in the others.

const { BOLD, UNDERLINE } = TextAttributes;
/** The least a screen needs. */
export const LEAST = { cols: 80, rows: 24 };
/** How often it is drawn, in ms: while something moves, and while nothing does. */
const MOVING = 1000 / 14;
const STILL = 500;
const ASK = 1000;
/** A daemon that doesn't know what "live" means asks the cloud each time. */
const ASK_SELDOM = 30_000;
const READ = 10_000;

/** How the page was left: with this exit code, or for a shell in the folder of this run. */
export type End = number | { shell: string };

/** Shows the page until the person leaves it. */
export async function openPage(o: { source?: Source; drawer?: Drawer } = {}): Promise<End> {
  const source = o.source ?? fromDaemon();
  const drawer = o.drawer ?? makeDrawer();
  /** The last 30 days, and all of this month. */
  const read = () => source.past(Math.min(dayStarts(Date.now(), 30)[0]!, monthStart(Date.now())));
  // (read before the page is there: an error on it would go with it, unseen)
  const shown: Shown = {
    ...{ status: null, heardAt: 0, trouble: null },
    ...{ past: read(), degrees: source.degrees(), output: null },
    ...{ waitingCosts: 0.2, mistake: null, setup: null },
  };
  /** What is written down, and what config.toml says of waiting. */
  const readConfig = async () => {
    const setup = await source.setup();
    // (each time it is a new object, and hardly ever another one)
    if (JSON.stringify(setup) !== JSON.stringify(shown.setup)) shown.setup = setup;
    try {
      Object.assign(shown, { waitingCosts: await source.waitingCosts(), mistake: null });
    } catch (e) {
      // (without the folder, which has no room; and what it was before still counts)
      shown.mistake = (e as Error).message.replace(/^.*(?=waiting_costs)/s, "").replace(/^.*\/(?=config\.toml)/, "");
    }
  };
  const renderer = await createCliRenderer({
    ...{ exitOnCtrlC: false, exitSignals: [], consoleMode: "disabled", openConsoleOnError: false },
    ...{ useMouse: true, enableMouseMovement: true, backgroundColor: C.page },
  });
  const size = () => ({ width: renderer.terminalWidth, height: renderer.terminalHeight });
  const canvas = new FrameBufferRenderable(renderer, { id: "page", ...size() });
  renderer.root.add(canvas);

  const over = Promise.withResolvers<End>();
  let left = false;
  let clock: Timer | undefined;
  let sheet: Cells = makeSheet(size().width, size().height);
  let spots: Spot[] = [];
  let view = firstView(Date.now());

  /** Gives the terminal back, however this ends. */
  const leave = (how: End | Error) => {
    if (left) return;
    left = true;
    clearTimeout(clock);
    source.leave();
    renderer.destroy();
    const given = Promise.race([renderer.closed.catch(() => {}), Bun.sleep(500)]);
    void given.then(() => (how instanceof Error ? over.reject(how) : over.resolve(how)));
  };

  /** The terminal was closed: there is nothing to give back, and nobody to tell. OpenTUI would complain about that at the exit. */
  const gone = () => {
    process.removeAllListeners("exit");
    process.exit(129);
  };

  const inks = new Map<string, RGBA>();
  const ink = (hex: string) => {
    let got = inks.get(hex);
    if (!got) {
      got = RGBA.fromHex(hex);
      inks.set(hex, got);
    }
    return got;
  };
  function drawNow(): void {
    clearTimeout(clock);
    if (left) return;
    const now = Date.now();
    try {
      sheet.clear();
      if (sheet.width < LEAST.cols || sheet.height < LEAST.rows)
        sheet.text(`This page needs a window of ${LEAST.cols} by ${LEAST.rows}.`, EDGE, 1, C.soft);
      else spots = drawer.draw(sheet, view, shown, now);
      const { frameBuffer } = canvas;
      frameBuffer.clear(ink(C.page));
      sheet.pieces((s, x, y, cell) => {
        if (s.trim() || cell.bg !== C.page)
          frameBuffer.drawText(
            s,
            x,
            y,
            ink(cell.fg),
            ink(cell.bg),
            (cell.bold ? BOLD : 0) | (cell.link ? UNDERLINE : 0),
          );
      });
      canvas.requestRender();
    } catch (e) {
      leave(e as Error);
      return;
    }
    clock = setTimeout(drawNow, drawer.isMoving(view, shown, now) ? MOVING : STILL);
  }

  /** What the chosen run has printed, if that is to be seen. */
  async function readOutput(): Promise<void> {
    const { run } = view;
    if (run && view.open) shown.output = { run, lines: await source.output(run).catch(() => null) };
  }
  async function goOnAsking(): Promise<void> {
    while (!left) {
      const start = performance.now();
      try {
        const status = await source.status();
        // What isn't among those that run or are up any more is among those that are over, or it would be nowhere.
        const there = (s: Status | null) => [
          ...(s?.running ?? []).map((r) => r.id),
          ...(s?.accounts ?? []).flatMap((a) => ("error" in a ? [] : a.machines.map((m) => `${m.name} ${m.state}`))),
        ];
        if (there(status).join() !== there(shown.status).join()) shown.past = read();
        Object.assign(shown, { status, heardAt: Date.now(), trouble: null });
      } catch (e) {
        shown.trouble = (e as Error).message; // (said once it has been silent for a while)
      }
      shown.degrees = source.degrees();
      await readOutput();
      const isFresh = Date.now() - shown.heardAt < ASK;
      const pause = isFresh && !shown.status?.live ? ASK_SELDOM : ASK;
      await Bun.sleep(Math.max(100, start + pause - performance.now()));
    }
  }
  async function goOnReading(): Promise<void> {
    while (!left) {
      await readConfig();
      await Bun.sleep(READ);
      if (!left) shown.past = read();
    }
  }

  const say = (text: string, goesOn?: true) => {
    view = { ...view, said: { text, at: Date.now(), goesOn } };
    drawNow();
  };
  async function act(
    what: { stop: string } | { down: string; force: boolean } | { open: string } | { turn: true },
  ): Promise<void> {
    try {
      if ("turn" in what) {
        const text = await source.turn(shown.past.routing.at(-1)?.isOn === false);
        shown.past = read();
        await readConfig();
        return say(text[0]!.toUpperCase() + text.slice(1));
      }
      if ("open" in what) return say(await source.open(what.open));
      if ("stop" in what) {
        const run = shown.status?.running.find((r) => r.id === what.stop);
        return say(run ? source.stop(run) : "It has already finished.");
      }
      say(`${what.down} is being deleted …`, true);
      const got = await source.down(what.down, what.force);
      if (got.ok || !got.busy || what.force) return say(got.message);
      // It is asked once more, now with what that ends. But the answer may come late: a `y` is for the question that the person is
      // looking at, so this one takes no other's place, and isn't asked of someone who is elsewhere by now.
      const isThere = view.screen === "machines" && view.machine === what.down && !view.asking;
      if (!isThere) return say(got.message);
      const its = (shown.status?.running ?? []).filter((r) => r.machine === what.down);
      const runs = its.map((r) => `"${cut(clean(gist(r.command)), 40)}"`).join(", ");
      const text = runs ? `${got.message} It runs ${runs}.` : got.message;
      view = { ...view, said: null, asking: { what: "down", id: what.down, text, force: true } };
    } catch (e) {
      say((e as Error).message);
    }
  }
  function on(k: Key): void {
    const before = view;
    const got = press(view, k, spots, Date.now());
    view = got.view;
    if (got.act && "quit" in got.act) leave(0);
    else if (got.act && "shell" in got.act) leave({ shell: got.act.shell });
    else if (got.act) void act(got.act).then(drawNow);
    else if (view.open && (view.run !== before.run || !before.open)) void readOutput().then(drawNow);
    else drawNow();
  }
  renderer.keyInput.on("keypress", (k) => {
    if (k.ctrl && k.name === "c") return leave(130);
    if (!k.ctrl && !k.meta) on({ name: k.name });
  });
  canvas.onMouseDown = (e) => on({ click: { x: e.x, y: e.y } });
  canvas.onMouseMove = (e) => {
    const was = view.over;
    view = press(view, { over: { x: e.x, y: e.y } }, spots, Date.now()).view;
    if (was || view.over) drawNow();
  };
  renderer.on("resize", (width: number, height: number) => {
    canvas.width = width;
    canvas.height = height;
    sheet = makeSheet(width, height);
    spots = [];
    drawNow();
  });
  const fail = (e: unknown) => leave(e as Error);
  const heard: [on: NodeJS.EventEmitter, what: string, then: (e: unknown) => void][] = [
    [process, "SIGINT", () => leave(130)],
    [process, "SIGTERM", () => leave(143)],
    [process, "SIGHUP", gone],
    [process, "uncaughtException", fail],
    [process, "unhandledRejection", fail],
    // (of a terminal that is closed, a read may fail before the hang-up is heard)
    [process.stdin, "error", (e) => ((e as NodeJS.ErrnoException).code === "EIO" ? gone() : fail(e))],
  ];
  for (const [on, what, then] of heard) on.on(what, then);
  renderer.closed.then(
    () => leave(0),
    () => left || gone(),
  );

  drawNow();
  void goOnAsking();
  void goOnReading();
  // All of it: after the page there may be a shell, and until that has its machine a Ctrl-C has to end the process again.
  return over.promise.finally(() => {
    for (const [on, what, then] of heard) on.off(what, then);
  });
}
