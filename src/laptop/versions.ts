import { type GitCtx, gitBytes } from "../shared/git.ts";
import type { ToolsConfig } from "./config.ts";

/** The tools heatpipe installs by version, and what other files call them. */
export const TOOLS = ["node", "npm", "pnpm", "yarn", "bun", "deno", "go", "rust", "python", "uv", "ffmpeg"];
const ALIASES: Record<string, string> = { nodejs: "node", golang: "go", python3: "python" };

/** A version, or a name for one as "lts/iron". Never a range, and nothing that a program could take for an option. */
export const isVersion = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][\w.+/-]*$/.test(v);

type Found = Record<string, string>;
const only = (tool: string, version: unknown): Found => (isVersion(version) ? { [tool]: version } : {});
const firstLine = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#")) ?? "";
const node = (text: string) =>
  only(
    "node",
    firstLine(text)
      .replace(/^v(?=\d)/, "")
      .replace("lts/*", "lts"),
  );

function fromMise(text: string): Found {
  const tools = (Bun.TOML.parse(text) as { tools?: Record<string, unknown> }).tools ?? {};
  const found: Found = {};
  for (const [name, said] of Object.entries(tools)) {
    const tool = ALIASES[name] ?? name;
    const one = Array.isArray(said) ? said[0] : said; // (the first is the one in use)
    const version = typeof one === "object" && one !== null ? (one as { version?: unknown }).version : one;
    if (TOOLS.includes(tool)) Object.assign(found, only(tool, version));
  }
  return found;
}

/** Each file that can say a version, the ones that count more later. */
const READERS: [string, (text: string) => Found][] = [
  ["go.mod", (t) => only("go", (t.match(/^toolchain go(\S+)/m) ?? t.match(/^go (\S+)/m))?.[1])],
  ["rust-toolchain", (t) => (t.includes("[") ? rust(t) : only("rust", firstLine(t)))],
  ["rust-toolchain.toml", rust],
  [".python-version", (t) => only("python", firstLine(t))],
  [".nvmrc", node],
  [".node-version", node],
  [
    "package.json",
    (t) => {
      const [, name, version] = String(JSON.parse(t).packageManager ?? "").match(/^([a-z]+)@([^+]+)/) ?? [];
      return name && TOOLS.includes(name) ? only(name, version) : {};
    },
  ],
  [
    ".tool-versions",
    (t) => {
      const found: Found = {};
      for (const line of t.split("\n")) {
        const [name, version] = line.replace(/#.*/, "").trim().split(/\s+/);
        const tool = ALIASES[name ?? ""] ?? name ?? "";
        if (TOOLS.includes(tool)) Object.assign(found, only(tool, version));
      }
      return found;
    },
  ],
  [".mise.toml", fromMise],
  ["mise.toml", fromMise],
];
function rust(text: string): Found {
  return only("rust", (Bun.TOML.parse(text) as { toolchain?: { channel?: string } }).toolchain?.channel);
}

/** Which versions of which tools a project says it wants, in the files at its root. They are read from the tree itself, so a
 * branch or an edit counts as it is sent. `from` is filled with which file said it, by tool. */
export async function statedVersions(ctx: GitCtx, tree: string, from: Found = {}): Promise<Found> {
  const files = await readFiles(
    ctx,
    tree,
    READERS.map(([file]) => file),
  );
  const found: Found = {};
  for (const [file, read] of READERS) {
    const text = files.get(file);
    if (text === undefined) continue;
    try {
      const said = read(text);
      Object.assign(found, said);
      for (const tool of Object.keys(said)) from[tool] = file;
    } catch {} // (a file that isn't well-formed says nothing; whoever uses it will complain)
  }
  return found;
}

/** Files at a tree's root, all in one question. */
async function readFiles(ctx: GitCtx, tree: string, names: string[]): Promise<Map<string, string>> {
  const out = Buffer.from(await gitBytes(ctx, ["cat-file", "--batch"], names.map((n) => `${tree}:${n}\n`).join("")));
  const files = new Map<string, string>();
  let at = 0;
  for (const name of names) {
    const end = out.indexOf(10, at);
    const [, type, size] = out.toString("utf8", at, end).split(" ");
    at = end + 1;
    if (type !== "blob") {
      if (size !== undefined && /^\d+$/.test(size)) at += Number(size) + 1; // (a folder by that name)
      continue;
    }
    files.set(name, out.toString("utf8", at, at + Number(size)));
    at += Number(size) + 1;
  }
  return files;
}

/** What the project states counts, unless the configuration says the same more exactly: "22" and 22.23.2. */
export function wantedTools(config: ToolsConfig | null, stated: Found): Found {
  const wanted = { ...config?.versions };
  for (const [tool, version] of Object.entries(stated))
    if (!wanted[tool]?.startsWith(`${version}.`)) wanted[tool] = version;
  return wanted;
}
