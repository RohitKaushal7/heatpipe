// heatpipe's rules are written for Bun. What they need of it, for a browser and for the build, which runs in Node. To be imported
// before them.
const all = globalThis as { Bun?: unknown };
all.Bun ??= {
  // The rules name each command by a hash, for the record of past runs. The page keeps no record.
  CryptoHasher: class {
    update() {
      return this;
    }
    digest() {
      return "0".repeat(64);
    }
  },
};
const regExp = RegExp as { escape?: (text: string) => string };
regExp.escape ??= (text) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

export {};
