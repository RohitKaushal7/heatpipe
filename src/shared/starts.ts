/** Files that make something run on a laptop without anybody starting them: by going into the folder, opening it in an editor or
 * an agent, installing, committing. Others can log in to a rented machine, so none of these is taken from one unasked. */
const NAMES = [
  // Installing. The locks say which packages it is that then run.
  /package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-(lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|(cargo|uv|poetry|pdm|flake|deno|composer|gemfile|devenv)\.lock/,
  /\.npmrc|\.yarn|\.yarnrc(\.yml)?|\.pnpmfile\.[cm]?js|\.pnp\..+|bunfig\.toml|\.cargo|rust-toolchain(\.toml)?|Pipfile(\.lock)?|go\.sum/,
  // Going into the folder.
  /\.envrc(\..+)?|\.?mise(\..+)?\.toml|\.mise|\.config|\.tool-versions|(flake|shell|default|devenv)\.nix|devenv\.yaml/,
  // Committing.
  /\.git.*|\.husky|\.vite-hooks|\.?simple-git-hooks\..+|\.?lefthook(-local)?\.(ya?ml|toml|json)|\.pre-commit-config\.ya?ml/,
  // heatpipe itself: it says what else comes back.
  /heatpipe\.toml/,
  // Editors and agents.
  /\.vscode|\.idea|\.zed|\.devcontainer|\.exrc|\.nvimrc|\.nvim\.lua|\.lazy\.lua|\.mcp\.json|\.(cursor|windsurf)(rules)?/,
  /\.claude|\.codex|\.agents|\.opencode|opencode\.jsonc?|\.gemini|(CLAUDE|AGENTS|GEMINI)(\..+)?\.md/,
].map((r) => new RegExp(`^(${r.source})$`, "i"));

/** `file`: from its folder's root. */
export const startsSomething = (file: string): boolean =>
  file.split("/").some((part) => NAMES.some((r) => r.test(part)));
