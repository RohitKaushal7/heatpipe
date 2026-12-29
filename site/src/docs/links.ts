import path from "node:path";
import { REPO } from "../data/project.ts";

// The docs are the files that lie in the repo, and lead to each other as files do. On the site they are pages, and what isn't
// published is on GitHub.

export const FIRST = "README.md";
/** In the menu's order. Others that lie in docs/ come after these by themselves. */
const ORDER = [
  FIRST,
  "docs/routing.md",
  "docs/machines.md",
  "docs/oracle.md",
  "docs/own-machines.md",
  "docs/status.md",
];
export const byOrder = (a: string, b: string): number => {
  const at = (file: string) => (ORDER.includes(file) ? ORDER.indexOf(file) : ORDER.length);
  return at(a) - at(b) || a.localeCompare(b);
};
export const slugOf = (file: string): string | undefined =>
  file === FIRST ? undefined : path.posix.basename(file, ".md");
export const pageOf = (file: string): string => (file === FIRST ? "/docs" : `/docs/${slugOf(file)}`);

/** Where a link in `file` leads on the site. */
export function linkFrom(file: string, href: string, pages: string[]): string {
  if (/^([a-z][a-z0-9+.-]*:|#|\/)/i.test(href)) return href;
  const [target = "", hash] = href.split("#");
  const to = path.posix.normalize(path.posix.join(path.posix.dirname(file), target)).replace(/\/$/, "");
  return `${pages.includes(to) ? pageOf(to) : `${REPO}/blob/main/${to}`}${hash === undefined ? "" : `#${hash}`}`;
}

/** The text as the site shows it: links lead to pages, and a wide table scrolls by itself. */
export const publish = (html: string, file: string, pages: string[]): string =>
  html
    .replace(
      /(<a\b[^>]*?\bhref=")([^"]*)"/g,
      (_, before: string, href: string) => `${before}${linkFrom(file, href, pages)}"`,
    )
    .replace(/<table>/g, '<div class="wide" tabindex="0"><table>')
    .replace(/<\/table>/g, "</table></div>")
    // (a head that says nothing is no head)
    .replace(/<th\b([^>]*)><\/th>/g, "<td$1></td>");
