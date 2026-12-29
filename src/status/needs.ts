import type { Status } from "../laptop/messages.ts";
import { projectName } from "./past.ts";

// What only a person can put right, in the same words on the page and in the text.

type Account = Exclude<Status["accounts"][number], { error: string }>;
const last = (text: string) => text.trim().split("\n").at(-1)!;

export const watcherTrouble = (a: Account): string | null =>
  a.watcher?.ok === false ? `the watcher doesn't work: ${a.watcher.message}` : null;
export const brokenBase = (b: Status["broken"][number]): string =>
  `the base of ${projectName(b.project)} can't be built, so an older one or none is used: ${last(b.error)}`;

/** One line each, the most pressing first: what nobody can look after, what costs money, and what only doesn't work. */
export function needsOf(s: Status): string[] {
  const failed = s.accounts.filter((a) => "error" in a);
  const fine = s.accounts.filter((a) => !("error" in a)) as Account[];
  const several = s.accounts.length > 1;
  return [
    ...failed.map((a) => `${a.account}: ${a.error}`),
    ...fine.flatMap((a) => a.needsYou),
    ...fine.flatMap((a) => {
      const text = watcherTrouble(a);
      return text ? [several ? `${a.account}: ${text}` : text] : [];
    }),
    ...s.broken.map(brokenBase),
  ];
}
