import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { shareDir } from "./places.ts";
import { isElsewhere } from "./version.ts";

// Where heatpipe's hook has to be read so that commands typed there are caught.

export type HookPlace = {
  /** For the person. */
  what: string;
  file: string;
  /** What is added. */
  shown: string;
  isThere: boolean;
  add(): Promise<void>;
};

/** The shells' start-up files that this laptop has, and Claude Code's settings: that takes a shell's functions from its start-up
 * file, but not its PATH. Codex takes both. None for a heatpipe that keeps its things elsewhere, as in tests, unless told. */
export async function places(o?: { home: string; share: string; has?(shell: string): boolean }): Promise<HookPlace[]> {
  const { home, share } = o ?? {
    home: process.env.HEATPIPE_HOME || (isElsewhere() ? "" : homedir()),
    share: shareDir(),
  };
  if (!home) return [];
  const hook = path.join(share, "hook.sh").replace(new RegExp(`^${RegExp.escape(home)}/`), "~/");
  const line = `if [ -f ${hook} ]; then . ${hook}; fi`;
  const reads = (all: string) => all.includes("heatpipe/hook.sh") || all.includes(hook); // (however it was written)
  const text = (file: string) => readFile(file, "utf8").catch(() => null);
  const found: HookPlace[] = [];
  const has = o?.has ?? ((shell: string) => Bun.which(shell) !== null);
  for (const name of [".bashrc", ".zshrc"]) {
    if (!has(name.slice(1, -2))) continue;
    const file = path.join(home, name);
    const now = await text(file);
    if (now === null) continue;
    const isThere = reads(now);
    found.push({
      ...{ what: `every new ${name === ".bashrc" ? "bash" : "zsh"}, and Codex`, file, shown: line, isThere },
      async add() {
        if (isThere) return;
        const gap = now === "" ? "" : now.endsWith("\n") ? "\n" : "\n\n";
        await appendFile(file, `${gap}# heatpipe: heavy commands go to a cloud machine by themselves\n${line}\n`); // (it may be a link)
      },
    });
  }
  const claude = path.join((!o && process.env.CLAUDE_CONFIG_DIR) || path.join(home, ".claude"));
  if (await stat(claude).catch(() => null)) {
    const file = path.join(claude, "settings.json");
    const command = `[ -z "$CLAUDE_ENV_FILE" ] || echo '${line}' >> "$CLAUDE_ENV_FILE"`;
    const isThere = reads((await text(file)) ?? "");
    found.push({
      ...{ what: "Claude Code", file, shown: `a SessionStart hook that runs: ${command}`, isThere },
      async add() {
        if (isThere) return;
        const now = (await text(file)) ?? "{}\n";
        let settings: { hooks?: Record<string, unknown[]> };
        try {
          settings = JSON.parse(now);
        } catch (e) {
          throw new Error(`${file} can't be read as JSON (${(e as Error).message}), so nothing was changed in it`);
        }
        settings.hooks ??= {};
        settings.hooks.SessionStart = [
          ...(settings.hooks.SessionStart ?? []),
          { hooks: [{ type: "command", command }] },
        ];
        const indent = now.match(/^[{[]\r?\n([ \t]+)/)?.[1] ?? "  ";
        await writeFile(file, `${JSON.stringify(settings, null, indent)}\n`);
      },
    });
  }
  return found;
}
