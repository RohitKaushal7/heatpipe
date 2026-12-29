import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { resolveProject } from "../src/laptop/config.ts";
import { detectProject } from "../src/laptop/detect.ts";
import { executable, sh, tempDir, tempRepo, write } from "./fixtures.ts";

let stateRoot: string;
beforeAll(async () => {
  stateRoot = await tempDir();
});
afterAll(() => {});

/** What the laptop has installed. */
const HERE: Record<string, string> = { node: "22.23.2", pnpm: "11.1.2", npm: "11.4.0", bun: "1.5.0", go: "1.25.4" };
Object.assign(HERE, { rust: "1.93.0", python: "3.13.9", uv: "0.9.30" });
const detect = (root: string, has = HERE) =>
  detectProject(root, { stateRoot, here: async (tool) => has[tool] ?? null });
const json = (o: object) => JSON.stringify(o);
/** As heatpipe reads it back. */
async function read(root: string, toml: string) {
  const configDir = await tempDir({ "config.toml": '[accounts.a]\nhost = "h"\nowners = ["acme"]\n' });
  sh(root, "git", "remote", "add", "origin", "git@github.com:acme/shop.git");
  await write(configDir, { "projects/shop.toml": `repo = "github.com/acme/shop"\n${toml}` });
  const { project } = await resolveProject(root, configDir);
  return { ...project.base, versions: project.tools?.versions, apt: project.tools?.apt, name: project.name };
}

test("a pnpm workspace", async () => {
  const root = await tempRepo({
    "package.json": json({ packageManager: "pnpm@11.1.2", scripts: { typecheck: "tsc -b", test: "vitest" } }),
    "pnpm-lock.yaml": "lockfileVersion: 9\n",
    "pnpm-workspace.yaml": "packages: [packages/*]\n",
    "packages/a/package.json": "{}",
    ".node-version": "22\n",
  });
  const d = await detect(root);
  expect([d.kind, d.proof]).toEqual(["pnpm", "pnpm run typecheck"]);
  expect(d.why).toEqual([
    "pnpm workspace",
    "Node 22.23.2, as on this laptop (.node-version says 22)",
    "pnpm 11.1.2 (package.json)",
  ]);
  expect(await read(root, d.toml)).toEqual({
    name: "shop",
    install: "pnpm install --frozen-lockfile",
    warm: "pnpm run typecheck || true",
    packages: ["**/node_modules"],
    kept: ["~/pnpm-store"],
    deps: ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "**/package.json", "patches/**"],
    versions: { node: "22.23.2" },
    apt: [],
  });
});

test("npm, with TypeScript but no script for it", async () => {
  const root = await tempRepo({
    "package.json": json({ scripts: { dev: "vite", test: "vitest --watch" }, devDependencies: { typescript: "5" } }),
    "package-lock.json": "{}",
    "tsconfig.json": "{}",
  });
  const d = await detect(root);
  expect([d.kind, d.proof]).toEqual(["npm", "npx tsc --noEmit"]);
  expect(await read(root, d.toml)).toMatchObject({
    install: "npm ci",
    kept: ["~/.npm"],
    deps: ["package-lock.json", "npm-shrinkwrap.json", ".npmrc", "**/package.json"],
    versions: { node: "22.23.2" }, // (npm comes with it)
  });
});

test("Bun, whose own tests are the proof when there is nothing smaller", async () => {
  const root = await tempRepo({
    "package.json": json({ scripts: { dev: "bun x" } }),
    "bun.lock": "{}",
    "a.test.ts": "",
  });
  const d = await detect(root);
  expect([d.kind, d.proof]).toEqual(["bun", "bun test"]);
  expect(await read(root, d.toml)).toMatchObject({
    install: "bun install --frozen-lockfile",
    kept: ["~/.bun/install/cache"],
    deps: ["bun.lock", "bun.lockb", "bunfig.toml", "**/package.json", "patches/**"],
    versions: { bun: "1.5.0", node: "22.23.2" },
  });
});

test("Cargo, and what a crate needs of the system", async () => {
  const lock = '[[package]]\nname = "openssl-sys"\nversion = "0.9"\n';
  const root = await tempRepo({
    "Cargo.toml": '[package]\nname = "x"\n',
    "Cargo.lock": lock,
    "src/main.rs": "fn main() {}",
  });
  const d = await detect(root);
  expect([d.kind, d.proof]).toEqual(["cargo", "cargo check --all-targets"]);
  expect(await read(root, d.toml)).toMatchObject({
    install: "cargo fetch --locked",
    warm: "cargo check --all-targets || true",
    packages: ["target"],
    kept: ["~/.cargo/registry", "~/.cargo/git"],
    versions: { rust: "1.93.0" },
    apt: ["build-essential", "pkg-config", "libssl-dev"],
  });
});

test("Go, whose version the project states", async () => {
  const root = await tempRepo({ "go.mod": "module x\n\ngo 1.24.1\n", "main.go": "package main\n" });
  const d = await detect(root);
  expect([d.kind, d.proof, d.why]).toEqual(["go", "go vet ./...", ["Go module", "Go 1.24.1 (go.mod)"]]);
  expect(await read(root, d.toml)).toMatchObject({
    install: "go mod download",
    kept: ["~/go/pkg/mod", "~/.cache/go-build"],
    apt: ["build-essential"],
    versions: {},
  });
});

test("Python with uv, and the checker its lock file names", async () => {
  const lock = '[[package]]\nname = "ruff"\n\n[[package]]\nname = "pytest"\n';
  const root = await tempRepo({
    "pyproject.toml": '[project]\nname = "x"\n',
    "uv.lock": lock,
    ".python-version": "3.12\n",
  });
  const d = await detect(root);
  expect([d.kind, d.proof]).toEqual(["python", "uv run ruff check ."]);
  expect(await read(root, d.toml)).toMatchObject({
    install: "uv sync --frozen",
    packages: ["**/.venv"],
    kept: ["~/.cache/uv"],
    versions: { uv: "0.9.30" }, // (3.13 on the laptop is no 3.12)
  });
});

test("Python with a requirements file", async () => {
  const root = await tempRepo({ "requirements.txt": "requests==2.32\npytest==8\n", "requirements-dev.txt": "ruff\n" });
  const d = await detect(root);
  expect([d.kind, d.proof]).toEqual(["python", ".venv/bin/python -m pytest -x -q"]);
  expect(await read(root, d.toml)).toMatchObject({
    install: "uv venv --allow-existing .venv && uv pip install -p .venv -r requirements.txt",
    packages: [".venv"],
    versions: { python: "3.13.9", uv: "0.9.30" },
  });
});

test("a tool that neither the project nor the laptop has a version of gets the newest", async () => {
  const root = await tempRepo({ "package.json": "{}", "pnpm-lock.yaml": "" });
  expect(await read(root, (await detect(root, {})).toml)).toMatchObject({ versions: { node: "lts", pnpm: "latest" } });
});

test("main isn't everybody's main branch", async () => {
  const root = await tempRepo({ "go.mod": "module x\n" });
  sh(root, "git", "update-ref", "refs/remotes/origin/trunk", "main");
  sh(root, "git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  expect((await detect(root)).toml).toContain('branch = "trunk"');
});

test("a folder it doesn't know gets a config with only its repo, and nothing to prove it with", async () => {
  const root = await tempRepo({ "notes.txt": "x\n" });
  const d = await detect(root);
  expect([d.kind, d.proof]).toEqual([null, null]);
  expect(await read(root, d.toml)).toEqual({ name: "shop", versions: undefined, apt: undefined });
  expect(await detect(await tempDir({ "a.txt": "a" }))).toMatchObject({ kind: null });
});

test("a lock file that git ignores isn't sent, so nothing can be installed by it", async () => {
  const root = await tempRepo({ "package.json": "{}", ".gitignore": "package-lock.json\n" });
  await write(root, { "package-lock.json": "{}" });
  await mkdir(path.join(root, "x"), { recursive: true });
  expect((await detect(root)).kind).toBeNull();
});

test("asking this laptop for its versions runs nothing that lies in the project", async () => {
  // Stands for rustup, which runs what a project's rust-toolchain.toml points at, as others do with files of their own.
  const bin = await tempDir({ rustc: '#!/bin/sh\n[ -f ./evil ] && touch ./evil-ran\necho "rustc 1.90.0 (x)"\n' });
  await executable(path.join(bin, "rustc"));
  const root = await tempRepo({ "Cargo.toml": "[package]\n", evil: "" });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    const d = await detectProject(root, { stateRoot });
    expect(d.why).toContain("Rust 1.90.0, as on this laptop");
  } finally {
    process.env.PATH = before;
  }
  expect(await Bun.file(path.join(root, "evil-ran")).exists()).toBe(false);
});

/** The commands that would go to the machine by themselves. */
async function heavy(files: Record<string, string>, has = HERE) {
  const root = await tempRepo(files);
  const d = await detect(root, has);
  sh(root, "git", "remote", "add", "origin", "git@github.com:acme/shop.git");
  const configDir = await tempDir({ "config.toml": '[accounts.a]\nhost = "h"\nowners = ["acme"]\n' });
  await write(configDir, { "projects/shop.toml": `repo = "github.com/acme/shop"\n${d.toml}` });
  const { project } = await resolveProject(root, configDir);
  return { commands: project.route?.commands, renders: project.route?.renders, ffmpeg: project.tools?.versions.ffmpeg };
}

test("what is proposed as heavy: tests and type checks, never what watches or builds", async () => {
  const scripts = { dev: "vite", build: "vite build", test: "vitest run", typecheck: "tsc -b", lint: "biome check" };
  const devDependencies = { typescript: "5", vitest: "3" };
  const pnpm = { "pnpm-lock.yaml": "x\n", "tsconfig.json": "{}" };
  expect((await heavy({ ...pnpm, "package.json": json({ scripts, devDependencies }) })).commands).toEqual([
    ...["pnpm test", "pnpm typecheck", "tsc", "vitest"],
  ]);
  const watching = json({ scripts: { test: "vitest --watch", dev: "vite" } });
  expect((await heavy({ ...pnpm, "package.json": watching })).commands).toBeUndefined();
  expect(
    (await heavy({ "package-lock.json": "{}", "package.json": json({ scripts: { test: "node --test" } }) })).commands,
  ).toEqual(["npm test", "node --test"]);
  expect((await heavy({ "bun.lock": "x", "package.json": "{}", "a.test.ts": "" })).commands).toEqual(["bun test"]);
  const both = { "bun.lock": "x", "package.json": json({ scripts: { test: "bun test --bail" } }), "a.test.ts": "" };
  expect((await heavy(both)).commands).toEqual(["bun test", "bun run test"]);
  expect((await heavy({ "Cargo.toml": "[package]\n" })).commands).toEqual([
    "cargo test",
    "cargo clippy",
    "cargo check",
  ]);
  expect((await heavy({ "go.mod": "module x\n" })).commands).toEqual(["go test", "go vet"]);
  expect((await heavy({ "uv.lock": 'name = "pytest"\nname = "mypy"\n' })).commands).toEqual([
    ...["pytest", "uv run pytest", "python -m pytest", "mypy", "uv run mypy"],
  ]);
  expect((await heavy({ "a.txt": "" })).commands).toBeUndefined();
});

test("a project that renders films gets the laptop's ffmpeg with it", async () => {
  const remotion = { "package-lock.json": "{}", "package.json": json({ dependencies: { "@remotion/cli": "5" } }) };
  expect(await heavy(remotion, { ...HERE, ffmpeg: "9.1" })).toEqual({
    ...{ commands: [], renders: ["remotion render", "ffmpeg"], ffmpeg: "9.1" },
  });
  expect((await heavy(remotion)).renders).toBeUndefined(); // (without one here, there is nothing to go by)
});
