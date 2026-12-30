import { type GitCtx, gitBytes, gitList } from "../shared/git.ts";
import { run } from "../shared/proc.ts";
import { HERE_UNDER } from "./decide.ts";
import { TOOLS_ABOUT, unset, written, writtenTools } from "./settings.ts";
import { takeSnapshot } from "./snapshot.ts";
import { statedVersions } from "./versions.ts";

export type Detected = {
  kind: "pnpm" | "npm" | "bun" | "cargo" | "go" | "python" | null;
  /** The project's configuration, but for the line that says which repo it is for. */
  toml: string;
  /** A command that shows that the project works there, the smallest there is. */
  proof: string | null;
  /** What it was recognised by, for the person. */
  why: string[];
};
type Kind = NonNullable<Detected["kind"]>;
type Found = {
  what: string;
  install: string;
  packages: string[];
  kept: string[];
  deps: string[];
  tools: string[];
  apt?: string[];
  proof: string;
  /** Commands that could go to the machine by themselves. */
  heavy: string[];
  /** The same for those that make films. */
  renders?: string[];
};
/** The files that would be sent, and the text of one of them. */
type Files = { names: string[]; has(name: string): boolean; text(name: string): Promise<string> };

const LABEL: Record<string, string> = { node: "Node", bun: "Bun", go: "Go", rust: "Rust", python: "Python" };

/** Recognises a project by its lock file, and says how its packages are installed and what they depend on. It goes by the files
 * that would be sent: one that git ignores isn't there on the machine. */
export async function detectProject(
  root: string,
  /** `isCarried`: its configuration is to lie in the project itself, where it can't ask for everything. */
  o: { stateRoot: string; isCarried?: boolean; here?: (tool: string) => Promise<string | null> },
): Promise<Detected> {
  const here = o.here ?? versionHere;
  const { ctx, tree, isRepo } = await takeSnapshot(root, { stateRoot: o.stateRoot });
  const names = await gitList(ctx, ["ls-tree", "-r", "--name-only", "-z", tree]);
  const all = new Set(names);
  const files: Files = {
    names,
    has: (name) => all.has(name),
    text: async (name) => Buffer.from(await gitBytes(ctx, ["cat-file", "blob", `${tree}:${name}`])).toString(),
  };
  const branch = isRepo ? await mainBranch(root) : "main";
  const isMine = !o.isCarried;
  const settings = written("project", {
    ...{ repo: undefined, folder: undefined, name: unset("shop"), branch, exclude: [], env: isMine ? [] : undefined },
  });
  const top = `${settings}\n${isMine ? "" : NOT_HERE}`;
  for (const [kind, look] of Object.entries(KINDS) as [Kind, (f: Files) => Promise<Found | null>][]) {
    const found = await look(files);
    if (found) return write(kind, found, top, { ctx, tree, here, isMine });
  }
  return { kind: null, toml: `${top}\n${unknown(isMine)}`, proof: null, why: [] };
}
const NOT_HERE = `# env, needs and script can only be set in a file of your own in ~/.config/heatpipe/projects, because this one could come from others.
`;
const BASE = "# What every run starts with: the main branch with its packages installed and its caches filled.";
const ROUTE = `# With "heatpipe on", these commands go to the machine by themselves. To run one on your laptop, put HEATPIPE=off in front of it.`;
/** The same settings in a file for a project that nobody knows how to install: as comments, for a person to fill in. */
function unknown(isMine: boolean): string {
  const base = written("base", {
    ...{ install: unset("npm ci"), warm: unset("npm test || true"), packages: unset(["**/node_modules"]) },
    ...{ kept: unset(["~/.npm"]), deps: unset(["package-lock.json", "**/package.json"]) },
  });
  return `# heatpipe doesn't recognise this kind of project, so it installs nothing before a command runs. To change that, take away the # in front
# of these lines and fill them in.

${BASE}
# [base]
${base}

${TOOLS_ABOUT}
# [tools]
${writtenTools({ versions: {}, apt: null, script: isMine })}

${noRoute(isMine)}`;
}
/** For a project that has nothing heavy as far as anybody can tell. */
function noRoute(isMine: boolean): string {
  const route = written("route", {
    ...{ commands: unset(["npm test"]), renders: unset(["ffmpeg"]), needs: isMine ? unset([".env.test"]) : undefined },
    ...{ brings: unset(["coverage/"]), here_under: unset(HERE_UNDER / 1000), always_here_under: unset(5) },
    max_send: unset(10),
  });
  return `${ROUTE}\n# [route]\n${route}\n`;
}

async function write(
  kind: Kind,
  f: Found,
  top: string,
  o: { ctx: GitCtx; tree: string; isMine: boolean; here(tool: string): Promise<string | null> },
): Promise<Detected> {
  const from: Record<string, string> = {};
  const stated = await statedVersions(o.ctx, o.tree, from);
  const why = [f.what];
  const versions: Record<string, string> = {};
  for (const tool of f.tools) {
    const says = stated[tool];
    const has = await o.here(tool);
    const label = LABEL[tool] ?? tool;
    if (says && !has?.startsWith(`${says}.`)) why.push(`${label} ${says} (${from[tool]})`);
    else if (has) {
      // As exactly as the laptop has it, so that both run the same.
      why.push(`${label} ${has}, as on this laptop${says ? ` (${from[tool]} says ${says})` : ""}`);
      versions[tool] = has;
    } else {
      why.push(`the newest ${label}, because neither the project nor this laptop has a version of it`);
      versions[tool] = tool === "node" ? "lts" : tool === "rust" ? "stable" : "latest";
    }
  }
  const ffmpeg = f.renders ? await o.here("ffmpeg") : null;
  if (ffmpeg) versions.ffmpeg = ffmpeg; // (a film has to come out as it does here)
  const renders = ffmpeg ? [...f.renders!, "ffmpeg"] : [];
  const base = written("base", {
    ...{ install: f.install, warm: `${f.proof} || true`, packages: f.packages, kept: f.kept, deps: f.deps },
  });
  const lines = written("route", {
    ...{ commands: f.heavy, renders, needs: o.isMine ? [] : undefined, brings: [] },
    ...{ here_under: HERE_UNDER / 1000, always_here_under: 5, max_send: 10 },
  });
  const route = f.heavy.length + renders.length > 0 ? `${ROUTE}\n[route]\n${lines}\n` : noRoute(o.isMine);
  const toml = `${top}
${BASE}
[base]
${base}

${TOOLS_ABOUT}
[tools]
${writtenTools({ versions, apt: f.apt ?? [], script: o.isMine })}

${route}`;
  return { kind, toml, proof: f.proof, why };
}

/** Scripts that check something, the quicker ones first. */
const TYPES = ["typecheck", "type-check", "check-types", "check:types", "types", "tsc"];
const OTHERS = ["check", "lint", "build", "test"];
type Package = { scripts?: Record<string, string>; dependencies?: object; devDependencies?: object };
/** One that never ends proves nothing, and has no place on a machine. */
const watches = (script: string) => /(^|\s)(--watch|-w|watch|dev|serve)(\s|$)/.test(script);
async function packageOf(f: Files): Promise<Package> {
  try {
    return JSON.parse(await f.text("package.json"));
  } catch {
    return {}; // (none, or not well-formed: whoever installs will say so)
  }
}

/** Tests and type checks. Not builds: what they make would stay on the machine. */
async function heavyOf(f: Files, manager: string): Promise<Pick<Found, "heavy" | "renders">> {
  const p = await packageOf(f);
  const { scripts = {} } = p;
  const has = (name: string) => name in { ...p.dependencies, ...p.devDependencies };
  const named = ["test", ...TYPES].filter((name) => scripts[name] !== undefined && !watches(scripts[name]!));
  const isTested = Object.values(scripts).some((s) => /\bnode\b.*--test\b/.test(s));
  const films = [
    ...(has("remotion") || has("@remotion/cli") ? ["remotion render"] : []),
    ...(has("hyperframes") ? ["hyperframes render"] : []),
  ];
  return {
    heavy: [
      // (Bun has a test runner of its own by that name)
      ...named.map((name) => (manager === "bun" && name === "test" ? "bun run test" : `${manager} ${name}`)),
      ...(isTested ? ["node --test"] : []),
      ...(has("typescript") && f.names.some((n) => /(^|\/)tsconfig[^/]*\.json$/.test(n)) ? ["tsc"] : []),
      ...["vitest", "jest"].filter((t) => has(t) && Object.values(scripts).some((s) => s.includes(t) && !watches(s))),
    ],
    renders: films.length > 0 ? films : undefined,
  };
}

/** What pnpm, npm and Bun have in common. */
async function javascript(f: Files, o: { script(name: string): string; tsc: string; last: string }) {
  const p = await packageOf(f);
  const ends = (name: string) => {
    const text = p.scripts?.[name];
    return text !== undefined && !watches(text);
  };
  const types = TYPES.find(ends);
  const typescript = "typescript" in { ...p.dependencies, ...p.devDependencies } && f.has("tsconfig.json");
  const other = OTHERS.find(ends);
  if (types) return o.script(types);
  if (typescript) return o.tsc;
  return other ? o.script(other) : o.last;
}
const PACKAGES = ["**/node_modules"];

const KINDS: Record<Kind, (f: Files) => Promise<Found | null>> = {
  async pnpm(f) {
    if (!f.has("pnpm-lock.yaml")) return null;
    return {
      what: f.has("pnpm-workspace.yaml") ? "pnpm workspace" : "pnpm project",
      install: "pnpm install --frozen-lockfile",
      packages: PACKAGES,
      kept: ["~/pnpm-store"], // (machine/setup.sh has pnpm keep its store there)
      deps: ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "**/package.json", "patches/**"],
      tools: ["node", "pnpm"],
      ...(await heavyOf(f, "pnpm")),
      proof: await javascript(f, {
        script: (name) => `pnpm run ${name}`,
        tsc: "pnpm exec tsc --noEmit",
        last: "pnpm --version",
      }),
    };
  },
  async npm(f) {
    if (!f.has("package-lock.json") && !f.has("npm-shrinkwrap.json")) return null;
    return {
      what: "npm project",
      install: "npm ci",
      packages: PACKAGES,
      kept: ["~/.npm"],
      deps: ["package-lock.json", "npm-shrinkwrap.json", ".npmrc", "**/package.json"],
      tools: ["node"],
      ...(await heavyOf(f, "npm")),
      proof: await javascript(f, {
        script: (name) => `npm run ${name}`,
        tsc: "npx tsc --noEmit",
        last: "npm --version",
      }),
    };
  },
  async bun(f) {
    if (!f.has("bun.lock") && !f.has("bun.lockb")) return null;
    const tests = f.names.some((n) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(n));
    const { heavy, renders } = await heavyOf(f, "bun");
    return {
      ...{ heavy: [...(tests ? ["bun test"] : []), ...heavy], renders },
      what: "Bun project",
      install: "bun install --frozen-lockfile",
      packages: PACKAGES,
      kept: ["~/.bun/install/cache"],
      deps: ["bun.lock", "bun.lockb", "bunfig.toml", "**/package.json", "patches/**"],
      tools: ["bun", "node"],
      proof: await javascript(f, {
        script: (name) => `bun run ${name}`,
        tsc: "bunx tsc --noEmit",
        last: tests ? "bun test" : "bun --version",
      }),
    };
  },
  async cargo(f) {
    if (!f.has("Cargo.toml")) return null;
    const lock = f.has("Cargo.lock") ? await f.text("Cargo.lock") : null;
    const openssl = lock?.includes('name = "openssl-sys"');
    return {
      what: /^\s*\[workspace\]/m.test(await f.text("Cargo.toml")) ? "Cargo workspace" : "Cargo project",
      install: lock === null ? "cargo fetch" : "cargo fetch --locked",
      packages: ["target"],
      kept: ["~/.cargo/registry", "~/.cargo/git"],
      deps: ["Cargo.lock", "**/Cargo.toml", ".cargo/config.toml"],
      tools: ["rust"],
      apt: ["build-essential", ...(openssl ? ["pkg-config", "libssl-dev"] : [])],
      proof: "cargo check --all-targets",
      heavy: ["cargo test", "cargo clippy", "cargo check"],
    };
  },
  async go(f) {
    if (!f.has("go.mod")) return null;
    return {
      what: "Go module",
      install: "go mod download",
      packages: [],
      kept: ["~/go/pkg/mod", "~/.cache/go-build"],
      deps: ["**/go.mod", "**/go.sum", "go.work"],
      tools: ["go"],
      apt: ["build-essential"],
      proof: "go vet ./...",
      heavy: ["go test", "go vet"],
    };
  },
  async python(f) {
    const uv = f.has("uv.lock");
    if (!uv && !f.has("requirements.txt")) return null;
    const named = (await f.text(uv ? "uv.lock" : "requirements.txt")).toLowerCase();
    const has = (tool: string) => new RegExp(uv ? `^name = "${tool}"$` : `^${tool}\\b`, "m").test(named);
    const checks = [
      ["pyright", "pyright"],
      ["mypy", "mypy ."],
      ["ruff", "ruff check ."],
      ["pytest", "pytest -x -q"],
    ] as const;
    const starts = (tool: string) => [tool, ...(uv ? [`uv run ${tool}`] : [])];
    const heavy = ["pytest", "mypy", "pyright"]
      .filter(has)
      .flatMap((tool) => [...starts(tool), ...(tool === "pytest" ? ["python -m pytest"] : [])]);
    const check = checks.find(([tool]) => has(tool))?.[1] ?? "compileall -q .";
    if (uv)
      return {
        what: "Python project with uv",
        install: "uv sync --frozen",
        packages: ["**/.venv"],
        kept: ["~/.cache/uv"],
        deps: ["uv.lock", "**/pyproject.toml", ".python-version"],
        tools: ["python", "uv"],
        apt: ["build-essential"],
        heavy,
        proof: check.startsWith("compileall") ? `uv run python -m ${check}` : `uv run ${check}`,
      };
    return {
      what: "Python project with a requirements file",
      install: "uv venv --allow-existing .venv && uv pip install -p .venv -r requirements.txt",
      packages: [".venv"],
      kept: ["~/.cache/uv"],
      deps: ["requirements*.txt", ".python-version"],
      tools: ["python", "uv"],
      apt: ["build-essential"],
      heavy,
      proof: `.venv/bin/python -m ${check}`,
    };
  },
};

/** The branch the others start from, as the remote says. */
async function mainBranch(root: string): Promise<string> {
  const ask = async (...cmd: string[]) => {
    const r = await run(["git", ...cmd], { cwd: root, allowFail: true });
    return r.code === 0 ? Buffer.from(r.stdout).toString().trim() : null;
  };
  const head = await ask("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  if (head) return head.replace(/^origin\//, "");
  for (const name of ["main", "master"])
    if ((await ask("rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`)) !== null) return name;
  return "main";
}

const ASK: Record<string, string[]> = {
  go: ["go", "env", "GOVERSION"],
  rust: ["rustc", "--version"],
  python: ["python3", "--version"],
  ffmpeg: ["ffmpeg", "-version"],
};
/** The version this laptop uses. Asked from outside the project: some tools run what a project's own files point at. */
async function versionHere(tool: string): Promise<string | null> {
  const cmd = ASK[tool] ?? [tool, "--version"];
  if (!Bun.which(cmd[0]!)) return null;
  const r = await run(cmd, { cwd: "/", allowFail: true }).catch(() => null);
  return (
    (r?.code === 0 &&
      Buffer.from(r.stdout)
        .toString()
        .match(/\d+\.\d+(\.\d+)?/)?.[0]) ||
    null
  );
}
