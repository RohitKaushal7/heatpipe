import "./browser.ts";
import { decide } from "../../../src/laptop/decide.ts";
import { matchRule, plainForm } from "../../../src/laptop/heavy.ts";
import { isAsked } from "../../../src/laptop/known-variables.ts";
import { looksSecret } from "../../../src/shared/secrets.ts";
import { SHOP } from "./shop.ts";

// Where a command would run, for the page's "try a command". heatpipe's own rules decide; this only gathers what they ask for from a
// line of text, and says it in the words of `heatpipe why`. test/site.test.ts compares the two.

export type Row = { question: string; answer: string; stops?: true };
export type Answer = {
  /** The questions that were asked, up to the one that settled it. */
  rows: Row[];
  there: boolean;
  verdict: string;
  /** What to type to hear the same from heatpipe, and what it prints. */
  typed: string;
  why: string[];
};
export const QUESTIONS = [
  "Is it on the list?",
  "Can all it needs go along?",
  "Is it worth the trip?",
  "Is a machine there?",
] as const;

const ROUTE = {
  ...{ commands: SHOP.commands, renders: SHOP.renders, needs: [], brings: [] },
  ...{ hereUnder: 20_000, alwaysHereUnder: 5_000, maxSend: 10e6 },
};
/** Programs that have a stand-in: those that start others, and those the list begins with. */
const STAND_INS = new Set([
  ...["mise", "pnpm", "npm", "npx", "yarn", "bun", "bunx", "node"],
  ...[...SHOP.commands, ...SHOP.renders].map((rule) => rule.split(" ")[0]!),
]);
/** What starts others, and finds them as a shell does: by the stand-ins. */
const STARTS_OTHERS = /^(bash|sh|zsh|fish|make|just|xargs|watch)$/;
const NO_RULE = `here: none of ${SHOP.name}'s rules is about it, or it is one that always stays here`;
const HERE = "It runs on your laptop";
const THERE = "It runs on the machine";

/** The command behind `time`, `timeout 60` and the like, which find it as a shell does. What `env` sets counts as set. */
function behind(words: string[], set: string[]): string[] {
  const [first = "", ...rest] = words;
  const past = (valued: RegExp) => {
    let n = 0;
    while (n < rest.length && /^-./.test(rest[n]!)) n += valued.test(rest[n]!) ? 2 : 1;
    return rest.slice(n);
  };
  if (/^(time|nohup)$/.test(first)) return behind(past(/^$/), set);
  if (first === "nice") return behind(past(/^(-n|--adjustment)$/), set);
  if (first === "timeout") return behind(past(/^(-[ks]|--signal|--kill-after)$/).slice(1), set);
  if (first !== "env") return words;
  const own = past(/^(-u|--unset)$/);
  const from = own.findIndex((w) => !/^\w+=/.test(w));
  set.push(...(from < 0 ? own : own.slice(0, from)));
  return from < 0 ? [] : behind(own.slice(from), set);
}

/** `ms`: how long it took the last few times, null if it never ran. `isTerminal`: a person typed it, and could press keys. */
export function ask(line: string, o: { ms: number | null; up: boolean; isTerminal?: boolean }): Answer {
  const text = line.trim();
  const words = [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
  const from = words.findIndex((w) => !/^\w+=/.test(w));
  const set = from < 0 ? words : words.slice(0, from);
  const rest = from < 0 ? [] : behind(words.slice(from), set);
  const reads = rest.findIndex((w) => w.startsWith("<"));
  // (what it is given to read, or writes to, isn't part of the command)
  const argv = rest.filter((w, i) => !/^\d?[<>]/.test(w) && !/^\d?[<>]+$/.test(rest[i - 1] ?? ""));

  const rows: Row[] = [];
  const typed = [...set, "heatpipe why --", ...rest].join(" ");
  const end = (there: boolean, answer: string, why: string[], verdict = there ? THERE : HERE): Answer => {
    rows.push({ question: QUESTIONS[rows.length]!, answer, ...(there ? {} : { stops: true as const }) });
    return { rows, there, verdict, typed: why.length > 0 ? typed : "", why };
  };
  const pass = (answer: string) => rows.push({ question: QUESTIONS[rows.length]!, answer });

  if (argv.length === 0)
    return end(false, "Type a command, and heatpipe says where it would run", [], "Nothing to run yet");
  if (/[;&|`]|\$\(/.test(text))
    return end(false, "In a shell, each part of such a line is looked at by itself", [], "Try them one by one");
  const isTerminal = o.isTerminal ?? true;
  const script = (name: string) => SHOP.package.scripts[name] ?? null;
  const match = matchRule(argv, ROUTE, { isTerminal, script });
  if (!match) {
    const program = argv[0]!;
    const isCaught = STAND_INS.has(program.replace(/^.*\//, ""));
    // The same without what makes it stay, to tell one from the other.
    const calm = argv.filter((w) => !/^(--(watch(All)?|help|version)(=.*)?|-[wvh])$/.test(w));
    const isOne = matchRule(calm, ROUTE) !== null;
    if (isOne)
      return end(false, "It is, but not in this form: it would go on for ever, or only print a line", [NO_RULE]);
    if (isCaught) return end(false, `No, so the real ${program} starts at once`, [NO_RULE]);
    if (STARTS_OTHERS.test(program))
      return end(
        false,
        `Not itself, but what ${program} starts is looked at, each by itself`,
        [],
        "It depends on what it starts",
      );
    return end(false, `No. Nothing on it starts with ${program}, so it runs as if heatpipe weren't there`, [NO_RULE]);
  }
  const rule = `rule: ${match.rule}, in ${SHOP.config}`;
  if (set.includes("HEATPIPE=off"))
    return end(false, "HEATPIPE=off says not to ask", ["here: HEATPIPE=off is set", rule]);
  const isAsTyped = plainForm(argv).join(" ") === argv.join(" ");
  pass(isAsTyped ? `Yes: ${match.rule}` : `Yes. It is another way to type ${match.rule}`);

  // Files that it names, also as an option's value. Whether they are there, the page can't know.
  const named = argv.slice(1).map((w) => (w.startsWith("-") ? (w.match(/^-[^=]*=(.*)$/s)?.[1] ?? "") : w));
  const secret = named.find((w) => w !== "" && looksSecret(w));
  const away = named.find((w) => /^(\.\.|~|)\/./.test(w) && !/^\/(tmp\/|dev\/null$)/.test(w));
  const refused = secret
    ? `${secret} looks like a secret, and those stay on the laptop`
    : away
      ? `${away} lies outside the project, in no folder that the account lists`
      : null;
  const variables = set.map((w) => w.split("=")[0]!).filter(isAsked);
  const verdict = decide(
    {
      ...{ input: reads < 0 ? "none" : "given", variables: [...new Set(variables)].sort(), ffmpeg: null },
      ...{ named: { inside: [], folders: [], outs: [], refused }, isRender: match.isRender, steady: o.ms },
      guess: o.ms === null ? null : { ms: o.ms, of: "same" },
    },
    ROUTE,
  );
  const { why } = verdict;
  if (verdict.where === "here" && verdict.because !== "quick") return end(false, `No: ${why}`, [`here: ${why}`, rule]);
  pass("Yes: the folder as it is now, and it asks for nothing else");
  if (verdict.where === "here") return end(false, `No: ${why}`, [`here: ${why}`, rule]);
  pass(o.ms === null ? "Maybe: it was never run before, and may take minutes" : `Yes: ${why}`);
  if (o.up) return end(true, "Yes, so it starts there right away", ["on the machine: one is up", rule]);
  if (verdict.patience === 0)
    return end(false, "No, and this is too short to wait for one. A machine starts for the next command", [
      `here, while a machine starts: none is up, and ${why}`,
      rule,
    ]);
  const seconds = verdict.patience / 1000;
  return end(
    true,
    `No, so one is started. If it isn't ready within ${seconds} s, the command runs on your laptop after all`,
    [`on the machine, if one is ready within ${seconds} s, else here: none is up, and ${why}`, rule],
  );
}
