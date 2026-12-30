#!/usr/bin/env bun
import { allowCommand } from "./commands/allow.ts";
import { buildBase } from "./commands/base.ts";
import { checkCommand } from "./commands/check.ts";
import { FAILED, say, UsageError } from "./commands/common.ts";
import { downCommand } from "./commands/down.ts";
import { imageCommand } from "./commands/image.ts";
import { initCommand } from "./commands/init.ts";
import { removeCommand } from "./commands/remove.ts";
import { caughtCommand, turnCommand, whyCommand } from "./commands/route.ts";
import { runCommand } from "./commands/run.ts";
import { shellCommand } from "./commands/shell.ts";
import { statusCommand } from "./commands/status.ts";
import { stopRun } from "./commands/stop.ts";
import { watcherCommand } from "./commands/watcher.ts";
import { runDaemon } from "./laptop/daemon.ts";
import { leave } from "./laptop/here.ts";
import { refresh } from "./laptop/stand-ins.ts";
import { isKeptForAWhile, release } from "./laptop/version.ts";

const INSTALL =
  "heatpipe has to be installed: it deletes your machines later, and npx and bunx only keep programs for a while. Run npm install -g heatpipe, or bun add -g heatpipe.";

const HELP = `heatpipe runs a command on another machine, in an exact copy of your current folder.

  heatpipe init [--host NAME]
      set up a cloud account or your own Linux machine, set up this project, and test it with one of its commands.
      NAME is your machine's name in ~/.ssh/config

  heatpipe run [options] -- <command...>
      --with PATH      also send this folder; it has the same path on the machine (can be repeated)
      --out PATH       copy this file or folder back afterwards (can be repeated)
      --cpus N         give the command N CPUs
      --raw            don't replace the machine's own paths in the output
      --allow-large    allow sending more than 50 MB
      --timing         show where the time went
      --keep           if the command fails, keep its folder on the machine for an hour. Open it with heatpipe shell --run
      --max TIME       longest time the command may take, such as 12h or 90m (default: 6 hours, or what the account says)

  heatpipe shell [--with PATH] [--out PATH] [--cpus N]
      open a terminal on the machine, in an exact copy of your current folder. It closes after ten minutes without activity
  heatpipe shell --run RUN
      open a terminal in the folder of a failed run that was started with --keep

  heatpipe off
      turn heatpipe off: every command runs on your laptop, and heatpipe run is refused. A machine that is up finishes what it is
      running and is then deleted. It stays off, also after a restart, until you turn it on.
      To run a single command on your laptop, put HEATPIPE=off in front of it
  heatpipe on
      turn it on again. The commands on a project's list then go to the machine automatically (routing)
  heatpipe why -- <command...>
      show where a command would run, and why

  heatpipe status [--json]
      open a live page with running commands, your machines and the last 30 days. Press q to quit.
      In a pipe it prints a short text: the machine, what is running, this month's cost, and what needs your attention

  heatpipe status --follow
      for other programs: print everything as one line of JSON, and a new line whenever something changes

  heatpipe stop RUN
      stop a command, like pressing Ctrl-C where it was started

  heatpipe down [--force] [MACHINE]
      delete the machine now

  heatpipe remove [--force] ACCOUNT
      remove heatpipe from your own machine

  heatpipe allow [ACCOUNT]
      allow this one repo to run in one of your accounts, although no account lists its owner

  heatpipe watcher on|off [ACCOUNT]
      set up or remove a small program in your own Cloudflare account that deletes machines your laptop left behind,
      even while the laptop is off. It checks every 30 minutes. Run "on" again to update it

  heatpipe base build
      prepare the project's main branch, packages and caches on the machine

  heatpipe image rebuild [ACCOUNT]
      create the next machine from plain Ubuntu instead of the saved image

  heatpipe --version
      show the version

The exit code is the command's own, or 125 if heatpipe couldn't run it.`;

async function main(args: string[]): Promise<number> {
  const [first, second, ...rest] = args;
  if (first === "--help" || first === "-h" || first === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (first === "--version" || first === "-v" || first === "version") {
    process.stdout.write(`heatpipe ${release()}\n`);
    return 0;
  }
  if (isKeptForAWhile()) throw new Error(INSTALL);
  if (first === "run") return runCommand(args.slice(1));
  if (first === "shell") return shellCommand(args.slice(1));
  if (first === "status") return statusCommand(args.slice(1));
  if (first === "stop") return stopRun(args.slice(1));
  if (first === "down") return downCommand(args.slice(1));
  if (first === "remove") return removeCommand(args.slice(1));
  if (first === "image") return imageCommand(args.slice(1));
  if (first === "init") return initCommand(args.slice(1));
  if (first === "allow") return allowCommand(args.slice(1));
  if (first === "watcher") return watcherCommand(args.slice(1));
  if (first === "on" || first === "off") return turnCommand(first === "on", args.slice(1));
  if (first === "why") return whyCommand(args.slice(1));
  if (first === "caught") return caughtCommand(args.slice(1)); // (the stand-ins call it)
  if (first === "check") return checkCommand(); // (a timer runs it)
  if (first === "daemon") return runDaemon().then(() => 0); // (heatpipe starts it itself)
  if (first === "base" && second === "build") return buildBase(rest);
  throw new UsageError(HELP);
}

// `heatpipe run … | head`: the reader has what it wanted, so there is nothing to say.
process.stdout.on("error", () => process.exit(0));
const args = process.argv.slice(2);
// Rules may have changed since the last command: a new one may have a word that no stand-in looks for yet.
const fresh = args[0] === "daemon" || args[0] === "check" || isKeptForAWhile() ? null : refresh().catch(() => {});
main(args).then(
  async (code) => {
    await fresh;
    leave(code);
  },
  (e) => {
    say(e instanceof UsageError ? e.message : `heatpipe: ${e.message}`);
    process.exit(FAILED);
  },
);
