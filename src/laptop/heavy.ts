import path from "node:path";

// Which commands a project calls heavy. A rule is a command as one would type it; the same command is typed in many ways.

export type Match = {
  /** As it is in the configuration. */
  rule: string;
  /** Needs the laptop's own ffmpeg. */
  isRender: boolean;
  /** The same for the same command in the same folder, however it was typed. */
  key: string;
};
type Rules = { commands: string[]; renders: string[] };

/** Options that are followed by a value of their own, before the word that says what to do. */
const VALUED: Record<string, string[]> = {
  pnpm: ["--filter", "-F", "--filter-prod", "-C", "--dir", "--prefix", "--reporter", "--loglevel"],
  npm: ["-w", "--workspace", "--prefix", "-C", "--loglevel"],
  yarn: ["--cwd"],
  bun: ["--cwd", "--filter", "-F", "--config", "-c", "--preload", "-r", "--env-file"],
  node: [
    ...["--import", "--require", "-r", "--loader", "--experimental-loader", "--conditions", "-C", "--env-file"],
    ...["--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--title"],
  ],
};
const MANAGERS = ["pnpm", "npm", "yarn", "bun"];
const FETCHERS = ["npx", "bunx", "pnpx"];
const isOption = (word: string) => /^[-+]./.test(word);

/** How many words the options at the beginning take. */
function optionsAt(words: string[], valued: string[]): number {
  let n = 0;
  while (n < words.length && isOption(words[n]!) && words[n] !== "--") n += valued.includes(words[n]!) ? 2 : 1;
  return n;
}

/** The program that a file in node_modules is. */
function programOf(file: string): string | null {
  const at = path.normalize(file);
  return (
    at.match(/(?:^|\/)node_modules\/\.bin\/([\w.-]+)$/)?.[1] ??
    at.match(/(?:^|\/)node_modules\/.*\/bin\/([\w-]+)(?:\.[cm]?js)?$/)?.[1] ??
    at.match(/(?:^|\/)node_modules\/(?:.*\/)?([\w-]+)\/\1\.[cm]?js$/)?.[1] ??
    null
  );
}

/** The command without what only says how to start it, and that, apart. */
function parse(argv: string[]): { plain: string[]; how: string[] } {
  const [first, ...rest] = argv;
  if (!first) return { plain: [], how: [] };
  const name = programOf(first) ?? path.basename(first);
  const as = (words: string[], how: string[]) => {
    const inner = parse(words);
    return { plain: inner.plain, how: [...how, ...inner.how] };
  };
  if (name === "mise") {
    const at = optionsAt(rest, []);
    const end = rest.indexOf("--");
    // Anything else before the "--" asks for other versions or another folder.
    const isPlain =
      /^(exec|x)$/.test(rest[at] ?? "") &&
      end > at &&
      rest.slice(at + 1, end).every((w) => /^-[a-zA-Z]$|^--\w+$/.test(w) && !/^(-C|--cd)$/.test(w));
    return isPlain ? as(rest.slice(end + 1), []) : { plain: argv, how: [] };
  }
  const valued = VALUED[name] ?? [];
  const at = optionsAt(rest, valued);
  const [options, words] = [rest.slice(0, at), rest.slice(at)];
  if (FETCHERS.includes(name)) return as(words, []);
  if (MANAGERS.includes(name)) {
    if (options.some((o) => /^(-h|--help|-v|--version)$/.test(o))) return { plain: argv, how: [] };
    const [what, ...more] = words;
    if (what === "exec" || what === "dlx" || (what === "x" && name !== "pnpm")) {
      const own = more[0] === "--" ? more.slice(1) : more.slice(optionsAt(more, []));
      return as(own, options);
    }
    if (what === "run" || what === "run-script") {
      const skip = optionsAt(more, valued);
      return { plain: [name, ...more.slice(skip)], how: [...options, ...more.slice(0, skip)] };
    }
    return { plain: [name, ...words], how: options };
  }
  const program = name === "node" && words[0] ? programOf(words[0]) : null;
  if (program) return { plain: [program, ...words.slice(1)], how: options };
  return { plain: [name, ...rest], how: [] };
}
export const plainForm = (argv: string[]): string[] => parse(argv).plain;

const wordFits = (rule: string, word: string): boolean => {
  const [r, w] = [rule, word].map((x) => x.replace(/^\.\//, "")) as [string, string];
  if (r === w || (r.includes("/") && !r.includes("*") && w.endsWith(`/${r}`))) return true;
  return r.includes("*") && new RegExp(`^${r.split("*").map(RegExp.escape).join("[\\s\\S]*")}$`).test(w);
};
/** The rule's words are there in this order, with nothing but options between them. */
function fits(rule: string[], plain: string[]): boolean {
  if (rule.length === 0 || rule[0] !== plain[0]) return false;
  const valued = VALUED[plain[0]!] ?? [];
  let at = 1;
  for (const word of rule.slice(1)) {
    while (at < plain.length && !wordFits(word, plain[at]!)) {
      if (!isOption(plain[at]!)) return false;
      at += valued.includes(plain[at]!) ? 2 : 1;
    }
    if (at++ >= plain.length) return false;
  }
  return true;
}

/** Commands that go on for ever, only say something about themselves, or need what only this laptop has. */
function isForHere(plain: string[], isTerminal: boolean): boolean {
  const [program, ...args] = plain as [string, ...string[]];
  if (args.some((a) => /^--(watch|watchAll|help|version)$/.test(a))) return true;
  if (/^(tsc|vitest|jest)$/.test(program) && args.some((a) => /^-[wvh]$/.test(a))) return true;
  if (program === "vitest") return /^(watch|dev)$/.test(args[0] ?? "") || (isTerminal && args[0] !== "run");
  if (program !== "ffmpeg") return false;
  const inputs = args.filter((_, i) => args[i - 1] === "-i");
  return (
    inputs.length === 0 ||
    inputs.some((i) => i === "-" || i.startsWith("pipe:")) ||
    args.some((a) =>
      /^-(hwaccel|init_hw_device|vaapi_device|qsv_device)$|_(nvenc|vaapi|qsv|amf|vulkan|cuvid)\b/.test(a),
    )
  );
}

/** `cwd`: where in the project it was typed. `isTerminal`: a person can press keys. */
export function matchRule(argv: string[], r: Rules, o: { cwd?: string; isTerminal?: boolean } = {}): Match | null {
  const { plain, how } = parse(argv);
  if (plain.length === 0) return null;
  const find = (rules: string[]) => rules.find((rule) => fits(plainForm(rule.split(/\s+/).filter(Boolean)), plain));
  const render = find(r.renders);
  const rule = render ?? find(r.commands);
  if (!rule || isForHere(plain, o.isTerminal ?? false)) return null;
  const text = JSON.stringify([o.cwd ?? "", how, plain]);
  const key = new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
  return { rule, isRender: render !== undefined, key };
}

/** One word of each rule that every command it matches has in it, so that a stand-in can let the others pass at once. */
export function wordsOf(rules: string[]): string[] {
  const words = rules.flatMap((rule) => {
    const last = plainForm(rule.split(/\s+/).filter(Boolean)).at(-1) ?? "";
    const longest = last
      .replace(/^\.\//, "")
      .split("*")
      .toSorted((a, b) => b.length - a.length)[0];
    return longest ? [longest] : [];
  });
  return [...new Set(words)];
}
