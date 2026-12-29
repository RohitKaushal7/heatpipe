import path from "node:path";
import { tilde } from "../commands/common.ts";
import { type Account, NoAccountError, type Place, resolveProject } from "../laptop/config.ts";
import { configDir } from "../laptop/places.ts";
import type { Guide } from "./guide.ts";

// The project that heatpipe init is run in, and whose it is.

export const nameOf = (place: Place) => place.origin?.split("/").slice(1).join("/") ?? tilde(place.root);
export const ownerOf = (place: Place) => place.origin?.split("/")[1];
export const configFile = () => tilde(path.join(configDir(), "config.toml"));

/** The account this folder's work may go to already. */
export const accountOf = (cwd: string): Promise<Account | null> =>
  resolveProject(cwd, configDir()).then(
    (p) => p.account,
    (e) => {
      if (e instanceof NoAccountError) return null;
      throw e;
    },
  );

/** Whose projects may run there, besides this one's. */
export async function whose(place: Place, guide: Guide): Promise<{ owners: string[]; folders: string[] }> {
  const owner = ownerOf(place);
  if (!owner) {
    guide.settle(["Projects", tilde(place.root), "only this folder"]);
    return { owners: [], folders: [place.root] };
  }
  const read = (typed: string) =>
    typed
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean);
  const said = await guide.type({
    title: "Whose projects may run there?",
    about: [
      "GitHub owners, with a space between them. Projects of anybody else are never sent there, unless you allow one by its name.",
    ],
    first: owner,
    wrong: (typed) =>
      read(typed).includes(owner) ? null : `${nameOf(place)} belongs to ${owner}, so ${owner} has to be one of them.`,
    settled: (typed) => ["Projects", `of ${read(typed).join(", ")}`],
  });
  return { owners: read(said), folders: [] };
}

/** A number within limits. */
export async function number(
  guide: Guide,
  q: Omit<Parameters<Guide["type"]>[0], "first" | "wrong" | "settled"> & {
    first: number;
    least: number;
    most: number;
    settled: (n: number) => ReturnType<NonNullable<Parameters<Guide["type"]>[0]["settled"]>>;
  },
): Promise<number> {
  const { first, least, most, settled, ...rest } = q;
  const read = (typed: string) => (typed === "" ? Number.NaN : Number(typed.replace(/^\$/, "")));
  const said = await guide.type({
    ...{ ...rest, first: `${first}`, settled: (typed) => settled(read(typed)) },
    wrong: (typed) =>
      read(typed) >= least && read(typed) <= most
        ? null
        : `Enter a number from ${least} to ${most.toLocaleString("en")}.`,
  });
  return read(said);
}
