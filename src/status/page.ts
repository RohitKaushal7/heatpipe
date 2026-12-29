import { createCliRenderer, FrameBufferRenderable, RGBA } from "@opentui/core";
import type { Status } from "../laptop/messages.ts";
import { C } from "./colors.ts";
import { type Drawer, makeDrawer, type Shown } from "./draw.ts";
import { EDGE } from "./frame.ts";
import { dayStarts } from "./past.ts";
import { type Cells, makeSheet } from "./sheet.ts";
import { fromDaemon, type Source } from "./source.ts";
import { firstView, type Key, press, type Spot } from "./view.ts";
import { monthStart } from "./views.ts";

// The only file that knows OpenTUI: it asks, draws, listens and leaves. What a screen looks like is in the others.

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
  /** The last 30 days, and all of this month. */
  const read = () => source.past(Math.min(dayStarts(Date.now(), 30)[0]!, monthStart(Date.now())));
  const shown: Shown = { status: null, heardAt: 0, past: read(), degrees: source.degrees(), output: null };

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
          frameBuffer.drawText(s, x, y, ink(cell.fg), ink(cell.bg), cell.bold ? 1 : 0);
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
        Object.assign(shown, { status, heardAt: Date.now() });
      } catch {} // (the page says since when it has heard nothing)
      shown.degrees = source.degrees();
      await readOutput();
      const isFresh = Date.now() - shown.heardAt < ASK;
      const pause = isFresh && !shown.status?.live ? ASK_SELDOM : ASK;
      await Bun.sleep(Math.max(100, start + pause - performance.now()));
    }
  }
  async function goOnReading(): Promise<void> {
    while (!left) {
      await Bun.sleep(READ);
      if (!left) shown.past = read();
    }
  }

  const say = (text: string) => {
    view = { ...view, said: { text, at: Date.now() } };
    drawNow();
  };
  async function act(what: { stop: string } | { down: string; force: boolean }): Promise<void> {
    try {
      if ("stop" in what) {
        const run = shown.status?.running.find((r) => r.id === what.stop);
        return say(run ? source.stop(run) : "It is over already.");
      }
      say(`${what.down} is being deleted …`);
      const got = await source.down(what.down, what.force);
      if (got.ok || !got.busy || what.force) return say(got.message);
      // Something began to use it since the question was asked.
      view = { ...view, said: null, asking: { what: "down", id: what.down, text: got.message, force: true } };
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
  process.on("SIGINT", () => leave(130));
  process.on("SIGTERM", () => leave(143));
  process.on("SIGHUP", gone);
  const fail = (e: unknown) => leave(e as Error);
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  renderer.closed.then(
    () => leave(0),
    () => left || gone(),
  );

  drawNow();
  void goOnAsking();
  void goOnReading();
  return over.promise.finally(() => {
    process.off("uncaughtException", fail);
    process.off("unhandledRejection", fail);
  });
}
