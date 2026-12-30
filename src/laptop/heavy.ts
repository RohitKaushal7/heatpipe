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
/** What bun does itself, whatever script has the same name: `bun test` isn't `bun run test`. */
const BUNS_OWN =
  /^(test|x|repl|exec|install|i|add|a|remove|rm|update|outdated|link|unlink|publish|patch|pm|info|why|build|init|create|c|upgrade|audit)$/;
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
      const script = more.slice(skip);
      const run = name === "bun" && BUNS_OWN.test(script[0] ?? "") ? ["run"] : [];
      return { plain: [name, ...run, ...script], how: [...options, ...more.slice(0, skip)] };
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

const PICTURE = /\.(png|jpe?g|webp|bmp|tiff?)$/i;
const SOUND = /\.(wav|mp3|m4a|aac|opus|ogg|flac)$/i;
/** What ffmpeg does in a moment: a few pictures out of a film, pictures put together or compared, sound, streams copied as they are.
 * Nearly all that agents type is like that, and sending what it needs would take longer. */
function isLight(args: string[], inputs: string[]): boolean {
  const out = args.at(-1)!;
  const after = (names: RegExp) => args.find((_, i) => names.test(args[i - 1] ?? ""));
  const frames = after(/^-(frames(:v(:\d+)?)?|vframes)$/);
  const isMany = (file: string) => /%\d*d/.test(file);
  return (
    (frames !== undefined && Number(frames) <= 10) ||
    (PICTURE.test(out) && !isMany(out)) ||
    (/^(-|\/dev\/null)$/.test(out) && inputs.every((f) => PICTURE.test(f) && !/[*?]/.test(f) && !isMany(f))) ||
    SOUND.test(out) ||
    args.includes("-vn") ||
    after(/^-(c|codec|c:v|codec:v|vcodec)$/) === "copy"
  );
}

/** Commands that go on for ever, only say something about themselves, or need what only this laptop has. */
function isForHere(plain: string[], isTerminal: boolean): boolean {
  const [program, ...args] = plain as [string, ...string[]];
  if (args.some((a) => /^--(help|version|watch(All)?(=(?!false$).*)?)$/.test(a))) return true;
  if (/^(tsc|vitest|jest)$/.test(program) && args.some((a) => /^-([wvh]|bw|wb)$/.test(a))) return true;
  // (what comes after a script's name is for the script, but npm takes this for itself)
  if (MANAGERS.includes(program) && program !== "npm" && args.includes("-w")) return true;
  if (program === "vitest")
    return (
      /^(watch|dev)$/.test(args[0] ?? "") ||
      args.some((a) => /^--ui(=true)?$/.test(a)) ||
      (isTerminal && !/^(run|bench|list|related)$/.test(args[0] ?? "") && !args.includes("--run"))
    );
  if (program === "nodemon" || (program === "tsx" && args[0] === "watch")) return true;
  if (program !== "ffmpeg") return false;
  const inputs = args.filter((_, i) => args[i - 1] === "-i");
  return (
    inputs.length === 0 ||
    isLight(args, inputs) ||
    inputs.some((i) => i === "-" || i.startsWith("pipe:")) ||
    args.some((a) =>
      /^-(hwaccel|init_hw_device|vaapi_device|qsv_device)$|_(nvenc|vaapi|qsv|amf|vulkan|cuvid)\b/.test(a),
    )
  );
}

type Scripts = (name: string) => string | null;
/** What comes after programs that only set variables for it, as `cross-env CI=1`, `env -u X` or `dotenv -e .env --`. */
function withoutEnv(words: string[]): string[] {
  const [first = "", ...rest] = words;
  const end = rest.indexOf("--");
  if (/^(dotenv|dotenvx|env-cmd|infisical|doppler)$/.test(first) && end >= 0) return withoutEnv(rest.slice(end + 1));
  if (first === "env" && /^(-u|--unset)$/.test(rest[0] ?? "")) return withoutEnv(["env", ...rest.slice(2)]);
  if (/^(\w+=.*|cross-env|env|-i)$/.test(first)) return withoutEnv(rest);
  return words;
}
/** Whether a script of the project's comes to such a command. */
function endsInOne(plain: string[], isTerminal: boolean, script: Scripts, depth = 0): boolean {
  const [program, ...rest] = plain as [string, ...string[]];
  if (!MANAGERS.includes(program) || depth > 4) return false;
  const [name = "", ...more] = program === "bun" && rest[0] === "run" ? rest.slice(1) : rest;
  const text = program === "bun" && rest[0] !== "run" && BUNS_OWN.test(name) ? null : script(name);
  if (!text) return false;
  const parts = text.split(/&&|\|\|?|;|[()]/).map((p) => p.trim().split(/\s+/));
  const last = parts.findLastIndex((p) => p[0] !== "");
  parts[last]?.push(...(more[0] === "--" ? more.slice(1) : more));
  return parts.some((words) => {
    const inner = plainForm(withoutEnv(words));
    return inner.length > 0 && (isForHere(inner, isTerminal) || endsInOne(inner, isTerminal, script, depth + 1));
  });
}
/** Options that say which package's script it is. */
const ELSEWHERE = /^(--filter|--filter-prod|-F|-C|--dir|--prefix|--cwd|-w|--workspace|-r|--recursive)\b/;

/** `cwd`: where in the project it was typed. `isTerminal`: a person can press keys. `script`: what the package there calls so. */
export function matchRule(
  argv: string[],
  r: Rules,
  o: { cwd?: string; isTerminal?: boolean; script?: Scripts } = {},
): Match | null {
  const { plain, how } = parse(argv);
  if (plain.length === 0) return null;
  const find = (rules: string[]) => rules.find((rule) => fits(plainForm(rule.split(/\s+/).filter(Boolean)), plain));
  const render = find(r.renders);
  const rule = render ?? find(r.commands);
  const isTerminal = o.isTerminal ?? false;
  if (!rule || isForHere(plain, isTerminal)) return null;
  if (o.script && !how.some((w) => ELSEWHERE.test(w)) && endsInOne(plain, isTerminal, o.script)) return null;
  return { rule, isRender: render !== undefined, key: anyKey(argv, o.cwd ?? "") };
}
/** What tells any command from others, as `Match.key`. On fewer CPUs it takes less and longer, so it is another one. */
export function anyKey(argv: string[], cwd: string, cpus?: number): string {
  const { plain, how } = parse(argv);
  const text = JSON.stringify([cwd, how, plain, ...(cpus === undefined ? [] : [cpus])]);
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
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
