// heatpipe's rules are written for Bun. What they need of it, for a browser and for the build, which runs in Node. To be imported
// before them.

export const standIns = {
  /** The rules name each command by a hash, for the record of past runs. The page keeps no record. */
  CryptoHasher: class {
    update() {
      return this;
    }
    digest() {
      return "0".repeat(64);
    }
  },
  /** For names of files, where a star stands for anything. */
  Glob: class {
    readonly #whole: RegExp;
    constructor(pattern: string) {
      this.#whole = new RegExp(`^${pattern.split("*").map(escaped).join("[^/]*")}$`);
    }
    match(name: string) {
      return this.#whole.test(name);
    }
  },
};
function escaped(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
}

(globalThis as { Bun?: unknown }).Bun ??= standIns;
(RegExp as { escape?: typeof escaped }).escape ??= escaped;
