import type { RouteConfig } from "./config.ts";
import type { Named } from "./named.ts";

/** Why a command ran where it did, as a word that can be counted. `ready` and `waited`: there. All others: on the laptop. */
export type Because =
  /** A machine was ready, or was within the command's patience. */
  | "ready"
  | "waited"
  /** It takes so little that the machine would be slower. */
  | "quick"
  /** None was up, and it doesn't take long. One was started. */
  | "short"
  /** None was ready in time. */
  | "late"
  /** None could be had. */
  | "no-machine"
  /** It names a file that can't go along, or that is too large. */
  | "file"
  | "variable"
  | "input"
  | "ffmpeg"
  /** It draws a text in a font that the machine may not have. */
  | "font";

/** What it took: this very command last time, or most of its kind. */
export type Guess = { ms: number; of: "same" | "kind" };
export type Facts = {
  input: "none" | "given";
  /** Set for it, and not named in the project's configuration. Null: heatpipe's hook wasn't read, so nobody can tell. */
  variables: string[] | null;
  named: Named;
  /** For a render: what is wrong with the machine's ffmpeg. */
  ffmpeg: string | null;
  isRender: boolean;
  guess: Guess | null;
  /** In ms: what this very command takes for sure, if it has run well before. */
  steady: number | null;
};
export type Verdict =
  | { where: "here"; because: Because; why: string }
  /** `patience`: for how many ms it waits for a machine. None is needed at once. */
  | { where: "there"; patience: number; why: string };

/** Agents mostly let a command take two minutes in all, and a machine is there after 45 to 54 seconds. */
export const PATIENCE = 75_000;
/** What took less than this last time doesn't wait for a machine, unless the project says otherwise. */
export const HERE_UNDER = 20_000;

const seconds = (ms: number) => `${ms < 10_000 ? Math.round(ms / 100) / 10 : Math.round(ms / 1000)} s`;

export function decide(f: Facts, r: RouteConfig): Verdict {
  const here = (because: Because, why: string): Verdict => ({ where: "here", because, why });
  if (f.input === "given") return here("input", "its input comes from a file or a pipe");
  if (!f.variables)
    return here(
      "variable",
      "this shell hasn't loaded heatpipe's hook, so heatpipe can't tell which variables were set for the command",
    );
  if (f.variables.length > 0) {
    const one = f.variables.length === 1;
    const names = f.variables.join(", ").replace(/, ([^,]*)$/, " and $1");
    return here(
      "variable",
      `${names} ${one ? "is" : "are"} set, but ${one ? "isn't" : "aren't"} listed under env in the project's configuration`,
    );
  }
  if (f.named.refused) return here("file", f.named.refused);
  if (f.ffmpeg) return here("ffmpeg", f.ffmpeg);
  if (f.named.font) return here("font", f.named.font);
  if (f.steady !== null && f.steady < r.alwaysHereUnder)
    return here(
      "quick",
      `it only takes ${seconds(f.steady)}, and commands under ${seconds(r.alwaysHereUnder)} run locally`,
    );
  const { guess } = f;
  const why = !guess
    ? "it has never run before"
    : guess.of === "same"
      ? `it took ${seconds(guess.ms)} last time`
      : `similar commands take about ${seconds(guess.ms)}`;
  // (as long as nobody knows, it may take minutes, unless the project says that nothing is to wait. Films by hand are mostly short)
  const isShort = guess ? guess.ms < r.hereUnder : f.isRender || r.hereUnder >= NEVER;
  return { where: "there", patience: isShort ? 0 : PATIENCE, why };
}
/** Whoever sets more than a day doesn't want to wait at all. */
const NEVER = 24 * 3_600_000;
