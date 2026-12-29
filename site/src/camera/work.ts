import type { Now } from "./warmth.ts";

// What runs, and what that does: on the laptop it all piles up there, on the machine each command warms cores of its own.

const COMMANDS: [name: string, cores: number, seconds: number][] = [
  ["pnpm test", 6, 8],
  ["tsc --noEmit", 2, 5],
  ["cargo test", 5, 9],
  ["remotion render", 4, 12],
  ["pnpm test", 6, 8],
  ["go test ./...", 5, 7],
];
export type Job = { name: string; count: number; cores: number[]; until: number };

export class Work implements Now {
  isRouted = false;
  jobs: Job[] = [];
  laptop = 1;
  flow = 0;
  at = 0;
  readonly cores = new Float32Array(16);
  #next = 0;
  #pause = 0;

  route(on: boolean): void {
    this.isRouted = on;
    this.jobs = [];
    this.#pause = 0;
  }
  get busy(): number {
    return this.jobs.reduce((sum, j) => sum + j.count, 0);
  }
  /** Of the laptop: 37 when nothing runs, 96 when everything does. */
  get degrees(): number {
    return Math.round(37 + 59 * this.laptop);
  }

  #start(): void {
    const [name, count, seconds] = COMMANDS[this.#next++ % COMMANDS.length]!;
    const free = [...this.cores.keys()].filter((c) => !this.jobs.some((j) => j.cores.includes(c)));
    if (this.isRouted && free.length < count) return;
    const until = this.at + seconds * (this.isRouted ? 0.62 : 1.5);
    this.jobs.push({ name, count, until, cores: this.isRouted ? free.slice(0, count) : [] });
  }

  step(dt: number): void {
    this.at += dt;
    this.#pause -= dt;
    this.jobs = this.jobs.filter((j) => j.until > this.at);
    if (this.#pause <= 0 && this.jobs.length < 4) {
      this.#start();
      this.#pause = this.isRouted ? 0.7 : 0.25;
    }
    const near = (now: number, wanted: number, seconds: number) => now + (wanted - now) * Math.min(1, dt / seconds);
    const { isRouted } = this;
    this.laptop = near(this.laptop, isRouted ? 0.3 : Math.min(1, 0.45 + this.busy * 0.07), isRouted ? 1.5 : 1.1);
    this.flow = near(this.flow, isRouted && this.jobs.length > 0 ? 1 : 0, 0.4);
    for (let c = 0; c < 16; c++) {
      const n = this.jobs.findIndex((j) => j.cores.includes(c));
      const load =
        0.74 + 0.2 * Math.sin(this.at * (1.7 + (c % 5) * 0.23) + c * 2.1 + n) + 0.06 * Math.sin(this.at * 7 + c);
      this.cores[c] = near(this.cores[c]!, n >= 0 ? load : isRouted ? 0.2 : 0, 0.35);
    }
  }
}
