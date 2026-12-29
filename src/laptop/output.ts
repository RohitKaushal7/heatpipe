import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

// The end of what each run printed stays on the laptop for a week, for `heatpipe status`: the machine forgets it as soon as the
// command here has it. It can have secrets in it, as a test's output can, so only this user can read it, and `keep_output = false`
// in config.toml turns it off.

export const LINES = 200;
const MOST = 256 * 1024;
const WEEK = 7 * 24 * 3_600_000;
const NEWLINE = 10;

type Where = { stateRoot: string };
const folder = (o: Where) => path.join(o.stateRoot, "output");

/** Holds the last `MOST` bytes of what it is given. */
function makeEnd() {
  let held: Buffer | null = null;
  let at = 0;
  let isFull = false;
  return {
    push(bytes: Uint8Array): void {
      held ??= Buffer.allocUnsafe(MOST);
      const rest = bytes.length > MOST ? bytes.subarray(-MOST) : bytes;
      const first = Math.min(rest.length, MOST - at);
      held.set(rest.subarray(0, first), at);
      held.set(rest.subarray(first), 0);
      isFull ||= at + rest.length >= MOST;
      at = (at + rest.length) % MOST;
    },
    /** The last lines, from a whole letter on. */
    lines(): Buffer {
      if (!held) return Buffer.alloc(0);
      const all = isFull ? Buffer.concat([held.subarray(at), held.subarray(0, at)]) : held.subarray(0, at);
      let from = all.length - 1; // (the end of the last line isn't the beginning of another)
      for (let n = 0; n < LINES && from >= 0; n++) from = from === 0 ? -1 : all.lastIndexOf(NEWLINE, from - 1);
      from++;
      if (from === 0 && isFull) while ((all[from]! & 0xc0) === 0x80) from++;
      return Buffer.from(all.subarray(from));
    },
  };
}

/** Keeps the end of what is pushed, for `readOutput`. It is written at most once a second and at the end. Whatever goes wrong
 * with that is none of the command's concern. */
export function keepOutput(id: string, o: Where): { push(bytes: Uint8Array): void; end(): Promise<void> } {
  const file = path.join(folder(o), id);
  const last = makeEnd();
  let clock: Timer | null = null;
  let isNew = false;
  let saving = Promise.resolve();
  const save = async () => {
    isNew = false;
    const bytes = last.lines();
    try {
      await mkdir(folder(o), { recursive: true, mode: 0o700 });
      await writeFile(`${file}.part`, bytes, { mode: 0o600 });
      await rename(`${file}.part`, file);
    } catch {} // (a full disk)
  };
  const later = () => {
    clock ??= setTimeout(() => {
      saving = save().then(() => {
        clock = null;
        if (isNew) later();
      });
    }, 1000);
  };
  return {
    push(bytes) {
      last.push(bytes);
      isNew = true;
      later();
    },
    async end() {
      await saving;
      if (clock) clearTimeout(clock);
      await save();
    },
  };
}

/** Null if there is none: it is over a week old, from before heatpipe kept it, or wasn't to be kept. */
export async function readOutput(id: string, o: Where): Promise<string[] | null> {
  const file = Bun.file(path.join(folder(o), id));
  if (!(await file.exists())) return null;
  const text = await file.text();
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

/** Removes what is over a week old, or everything if none is to be kept. */
export async function sweepOutput(o: Where & { now: number; keep: boolean }): Promise<void> {
  for (const name of await readdir(folder(o)).catch(() => [])) {
    const file = path.join(folder(o), name);
    const age = o.now - ((await stat(file).catch(() => null))?.mtimeMs ?? o.now);
    if (!o.keep || age > WEEK) await rm(file, { force: true });
  }
}
