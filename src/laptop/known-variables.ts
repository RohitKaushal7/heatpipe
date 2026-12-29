// Variables by their names. Without anything of the laptop in it: the website asks here too.

/** Goes along with every run, since what programs print, sort and date depends on it. None of them is ever a secret. By the second
 * line many tools see that an agent reads what they print, and print less. */
export const WITH_EACH = new RegExp(
  `^(${[
    "TZ|LANG|LC_\\w+|TERM|COLUMNS|LINES|CI|NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE|COLORTERM",
    "CLAUDECODE|AI_AGENT|AGENT|CODEX_CI|CODEX_SANDBOX|CODEX_THREAD_ID|GEMINI_CLI|OPENCODE|CURSOR_AGENT",
  ].join("|")})$`,
);
/** What shells, git, mise and heatpipe change by themselves, and what comes with a tool that has a version of its own there. */
const THEIRS =
  /^(PATH|IFS|PWD|OLDPWD|SHLVL|_|TERM_PROGRAM.*|GIT_.*|_*MISE_.*|HEATPIPE.*|heatpipe_.*|HUSKY.*|GOROOT|GOBIN|GOPATH|CARGO_HOME|RUSTUP_(HOME|TOOLCHAIN)|VIRTUAL_ENV)$/;
/** What agents add for all the commands they start, by whole names or by beginnings that nothing else has: with OTEL_ or MCP_ also
 * begins what a person sets for a test. One that isn't here keeps commands on the laptop, and is named. */
const AGENTS = new RegExp(
  `^(${[
    "CLAUDE_CODE_(SESSION|CHILD|MESSAGING|SDK|MCP|TASK|ENABLE|SSE|PERSONS|STARTER)_\\w+|CLAUDE_CODE_(ENTRYPOINT|EXECPATH)",
    "__CLAUDE_CC_\\w+|CLAUDE_(EFFORT|PID|AGENT_SDK_VERSION|ENV_FILE|PROJECT_DIR|CONFIG_DIR)|OMARCHY_AGENT_CLAUDE_HOME",
    "MCP_CONNECTION_NONBLOCKING|OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE|COREPACK_ENABLE_AUTO_PIN",
    "NoDefaultCurrentDirectoryInExePath|DISABLE_(INSTALLATION_CHECKS|UPDATES|AUTOUPDATER)|(GH_)?PAGER",
    "CODEX_SANDBOX_NETWORK_DISABLED|CODEX_MANAGED_BY_\\w+|OPENCODE_(PID|BIN_PATH|SERVER)|GEMINI_CLI_NO_RELAUNCH",
    "T3CODE_(CLI_PATH|DESKTOP_HOST_SCOPE|THREAD_ID)",
  ].join("|")})$`,
);

/** Whether a command that has this variable set for it stays here, unless the project names it. */
export const isAsked = (name: string): boolean =>
  // (bash hands functions on under names that no variable can have)
  /^\w+$/.test(name) && ![WITH_EACH, THEIRS, AGENTS].some((r) => r.test(name));
