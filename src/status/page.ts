import { createCliRenderer, FrameBufferRenderable, RGBA } from "@opentui/core";
import type { Past } from "../laptop/db.ts";
import type { Status } from "../laptop/messages.ts";
import { C } from "./colors.ts";
import { drawFrame, drawKeys, EDGE } from "./frame.ts";
import { dayStarts } from "./past.ts";
import { type Cells, makeSheet, type Sheet } from "./sheet.ts";
import { fromDaemon, type Source } from "./source.ts";
import { firstView, type Key, press, type Spot, type View } from "./view.ts";

// The only file that knows OpenTUI: it asks, draws, listens and leaves. What a screen looks like is in the others.

/** Everything a screen is drawn from. */
export type Shown = {
  /** What the daemon said last, and when. */
  status: Status | null;
  heardAt: number;
  /** Why it says nothing, if it doesn't. */
  trouble: string | null;
  past: Past;
};
export type Draw = (s: Sheet, v: View, x: Shown, now: number) => Spot[];

/** The least a screen needs. */
export const LEAST = { cols: 80, rows: 24 };
/** How often it is drawn, in ms: while something moves, and while nothing does. */
const MOVING = 1000 / 14;
const STILL = 500;
const ASK = 1000;
/** A daemon that doesn't know what "live" means asks the cloud each time. */
const ASK_SELDOM = 30_000;
const READ = 10_000;

const draw: Draw = (s, v, x, now) => {
  const accounts = (x.status?.accounts ?? []).filter((a) => "spent" in a);
  const spots = drawFrame(s, v, accounts, now);
  drawKeys(s, [["q", "quit"]]);
  return spots;
};

/** Shows the page until the person leaves it. Gives the exit code. */
export async function openPage(o: { source?: Source; draw?: Draw } = {}): Promise<number> {
  const source = o.source ?? fromDaemon();
  const drawAll = o.draw ?? draw;
  const renderer = await createCliRenderer({
    ...{ exitOnCtrlC: false, exitSignals: [], consoleMode: "disabled", openConsoleOnError: false },
    ...{ useMouse: true, enableMouseMovement: true, backgroundColor: C.page },
  });
  const size = () => ({ width: renderer.terminalWidth, height: renderer.terminalHeight });
  const canvas = new FrameBufferRenderable(renderer, { id: "page", ...size() });
  renderer.root.add(canvas);

  const over = Promise.withResolvers<number>();
  let left = false;
  let clock: Timer | undefined;
  let sheet: Cells = makeSheet(size().width, size().height);
  let spots: Spot[] = [];
  let view = firstView(Date.now());
  const since = () => dayStarts(Date.now(), 30)[0]!;
  const shown: Shown = { status: null, heardAt: 0, trouble: null, past: source.past(since()) };

  /** Gives the terminal back, however this ends. */
  const leave = (how: number | Error) => {
    if (left) return;
    left = true;
    clearTimeout(clock);
    source.leave();
    renderer.destroy();
    const given = Promise.race([renderer.closed.catch(() => {}), Bun.sleep(500)]);
    void given.then(() => (typeof how === "number" ? over.resolve(how) : over.reject(how)));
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
      else spots = drawAll(sheet, view, shown, now);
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
    clock = setTimeout(drawNow, isMoving(now) ? MOVING : STILL);
  }
  /** Whether there is more to see in the next moment. */
  const isMoving = (now: number) => now - view.openedAt < 1000;

  async function goOnAsking(): Promise<void> {
    while (!left) {
      const start = performance.now();
      try {
        const status = await source.status();
        const ended = (s: Status | null) => s?.last.find((r) => r.endedAt !== null)?.id;
        if (ended(status) !== ended(shown.status)) shown.past = source.past(since());
        Object.assign(shown, { status, heardAt: Date.now(), trouble: null });
      } catch (e) {
        shown.trouble = (e as Error).message;
      }
      const pause = shown.status && !shown.status.live && !shown.trouble ? ASK_SELDOM : ASK;
      await Bun.sleep(Math.max(100, start + pause - performance.now()));
    }
  }
  async function goOnReading(): Promise<void> {
    for (; !left; await Bun.sleep(READ)) shown.past = source.past(since());
  }

  function on(k: Key): void {
    const got = press(view, k, spots, Date.now());
    view = got.view;
    if (got.act && "quit" in got.act) leave(0);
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
