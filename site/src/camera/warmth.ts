import type { Scene } from "./scene.ts";

// How warm each spot is, on a grid of 6 by 6 pixels. Each has something it tends to, sooner or later, and passes some of its heat on to
// its neighbours. The grid is small enough for a few hundred microseconds a step.

export const CELL = 6;
const AIR = 0;
const LAPTOP = 1;
const PIPE = 2;
const CORE = 3;
const MANIFOLD = 4;

/** From 0 to 1, all of them. */
export type Now = {
  laptop: number;
  /** How much goes through the pipes. */
  flow: number;
  cores: Float32Array;
  /** Seconds since the start, for what goes through the pipes in waves. */
  at: number;
};

export class Warmth {
  readonly nx: number;
  readonly ny: number;
  readonly now: Float32Array;
  readonly #kind: Uint8Array;
  /** How much of the laptop's heat comes to this spot. */
  readonly #share: Float32Array;
  /** Seconds until most of a change is there. */
  readonly #slow: Float32Array;
  /** Which core, or which pipe and how far along it. */
  readonly #core: Uint8Array;
  readonly #pipe: Uint8Array;
  readonly #along: Float32Array;

  constructor(s: Scene) {
    this.nx = Math.ceil(s.w / CELL) + 1;
    this.ny = Math.ceil(s.h / CELL) + 1;
    const n = this.nx * this.ny;
    this.now = new Float32Array(n);
    this.#kind = new Uint8Array(n);
    this.#share = new Float32Array(n);
    this.#slow = new Float32Array(n).fill(0.35);
    this.#core = new Uint8Array(n);
    this.#pipe = new Uint8Array(n);
    this.#along = new Float32Array(n);
    this.#lay(s);
  }

  #lay(s: Scene): void {
    const { nx, ny } = this;
    const isIn = (x: number, y: number, b: { x: number; y: number; w: number; h: number }, more: number) =>
      x > b.x - more && x < b.x + b.w + more && y > b.y - more && y < b.y + b.h + more;
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const [x, y, q] = [i * CELL, j * CELL, j * nx + i];
        if (isIn(x, y, s.deck, 0)) {
          this.#kind[q] = LAPTOP;
          const [dx, dy] = [(x - s.chip.x) / s.pitch, (y - s.chip.y) / s.pitch];
          const far = dx * dx * 0.62 + dy * dy;
          // A second, smaller one to the right: no laptop is warm in one place alone.
          const [ex, ey] = [(x - s.deck.x - s.deck.w * 0.71) / s.pitch, dy - 0.3];
          const other = Math.exp(-(ex * ex * 0.8 + ey * ey) / 5);
          this.#share[q] =
            0.44 * Math.exp(-far / 2.6) + 0.36 * Math.exp(-far / 16) + 0.2 * Math.exp(-far / 90) + 0.16 * other;
          this.#slow[q] = 1 + Math.sqrt(far) * 0.32;
        }
        const core = s.cores.findIndex((c) => isIn(x, y, c, 3));
        if (core >= 0) {
          this.#kind[q] = CORE;
          this.#core[q] = core;
          this.#slow[q] = 0.28;
        } else if (isIn(x, y, s.manifold, 2)) {
          this.#kind[q] = MANIFOLD;
          this.#slow[q] = 0.5;
        }
      }
    const reach = s.pipeWidth / 2 + 2;
    const cells = Math.ceil(reach / CELL);
    for (const [p, points] of s.pipes.entries())
      for (let at = 0; at < points.length; at += 2) {
        const [x, y] = points[at]!;
        for (let b = -cells; b <= cells; b++)
          for (let a = -cells; a <= cells; a++) {
            const [i, j] = [Math.round(x / CELL) + a, Math.round(y / CELL) + b];
            if (i < 0 || j < 0 || i >= nx || j >= ny || Math.hypot(i * CELL - x, j * CELL - y) > reach) continue;
            const q = j * nx + i;
            if (this.#kind[q]! >= CORE) continue;
            if (this.#kind[q] !== LAPTOP) {
              this.#kind[q] = PIPE;
              this.#slow[q] = 0.09;
            }
            this.#along[q] = at / points.length;
            this.#pipe[q] = p + 1;
          }
      }
  }

  /** Everything as warm as it gets, at once. */
  settle(o: Now): void {
    for (let q = 0; q < this.now.length; q++) this.now[q] = this.#wants(q, o);
  }

  #wants(q: number, o: Now): number {
    const wave = () => {
      const at = this.#along[q]! * 2.6 - o.at * 1.35 - this.#pipe[q]! * 0.37;
      const off = at - Math.floor(at) - 0.5;
      return Math.exp((-off * off) / 0.035);
    };
    switch (this.#kind[q]) {
      case LAPTOP: {
        const own = this.#share[q]! * o.laptop;
        return this.#pipe[q] && o.flow > 0.02 ? Math.max(own, (0.3 + 0.3 * wave()) * o.flow) : own;
      }
      case PIPE:
        return 0.13 + o.flow * (0.33 + 0.5 * wave());
      case CORE:
        return o.cores[this.#core[q]!]!;
      case MANIFOLD:
        return 0.12 + o.flow * 0.5;
      default:
        return 0;
    }
  }

  step(dt: number, o: Now): void {
    const { nx, ny, now } = this;
    for (let j = 1; j < ny - 1; j++)
      for (let i = 1; i < nx - 1; i++) {
        const q = j * nx + i;
        const around = (now[q - 1]! + now[q + 1]! + now[q - nx]! + now[q + nx]!) / 4 - now[q]!;
        now[q]! +=
          (this.#wants(q, o) - now[q]!) * Math.min(1, dt / this.#slow[q]!) +
          around * (this.#kind[q] === AIR ? 0.32 : 0.12);
      }
    now.copyWithin((ny - 1) * nx, (ny - 2) * nx, (ny - 1) * nx);
  }

  /** A warm finger, or whatever else touches it. */
  touch(x: number, y: number, radius: number, adds: number, most: number): void {
    const { nx, ny, now } = this;
    const cells = Math.ceil((radius * 2.4) / CELL);
    const [ci, cj] = [Math.round(x / CELL), Math.round(y / CELL)];
    for (let j = Math.max(0, cj - cells); j <= Math.min(ny - 1, cj + cells); j++)
      for (let i = Math.max(0, ci - cells); i <= Math.min(nx - 1, ci + cells); i++) {
        const q = j * nx + i;
        const far = ((i * CELL - x) ** 2 + (j * CELL - y) ** 2) / (2 * radius * radius);
        if (now[q]! < most) now[q] = Math.min(most, now[q]! + adds * Math.exp(-far));
      }
  }
}
