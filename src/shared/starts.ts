/** Files that make something run on a laptop without anybody starting them: by going into the folder, opening it in an editor or
 * an agent, installing, committing. Others can log in to a rented machine, so none of these is taken from one unasked. */
const NAMES =
  /^(package\.json|\.envrc|\.?mise(\..+)?\.toml|\.tool-versions|\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.c?js|bunfig\.toml|lefthook\.ya?ml|\.pre-commit-config\.ya?ml|\.husky|\.vscode|\.idea|\.zed|\.claude|\.codex|\.cursor|\.devcontainer|\.git.*)$/i;

/** `file`: from its folder's root. */
export const startsSomething = (file: string): boolean => file.split("/").some((part) => NAMES.test(part));
