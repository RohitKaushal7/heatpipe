#!/usr/bin/env bun
import { allowCommand } from "./commands/allow.ts";
import { buildBase } from "./commands/base.ts";
import { checkCommand } from "./commands/check.ts";
import { FAILED, say, UsageError } from "./commands/common.ts";
import { downCommand } from "./commands/down.ts";
import { imageCommand } from "./commands/image.ts";
import { initCommand } from "./commands/init.ts";
import { removeCommand } from "./commands/remove.ts";
import { caughtCommand, routeCommand, whyCommand } from "./commands/route.ts";
import { runCommand } from "./commands/run.ts";
import { shellCommand } from "./commands/shell.ts";
import { statusCommand } from "./commands/status.ts";
import { stopRun } from "./commands/stop.ts";
import { watcherCommand } from "./commands/watcher.ts";
import { runDaemon } from "./laptop/daemon.ts";
import { leave } from "./laptop/here.ts";
import { refresh } from "./laptop/stand-ins.ts";

const HELP = `heatpipe runs a command on another machine, in an exact copy of the folder you're in.

  heatpipe init [--host NAME]
      set up a cloud account or a Linux machine of your own, and this project, and prove it with one of its own commands.
      NAME is your machine's in ~/.ssh/config

  heatpipe run [options] -- <command...>
      --with PATH      send another folder too; it is at the same path there (can be repeated)
      --out PATH       bring this file or folder back afterwards (can be repeated)
      --cpus N         give the command N CPUs
      --raw            leave the machine's own paths in the output
      --allow-large    send more than 50 MB
      --timing         say where the time went
      --keep           if it fails, hold its folder on the machine for an hour, for heatpipe shell --run
      --max TIME       let it take this long, as 12h or 90m (6 hours, unless the account says otherwise)

  heatpipe shell [--with PATH] [--out PATH] [--cpus N]
      a terminal on the machine, in an exact copy of the folder you're in. It closes after ten quiet minutes
  heatpipe shell --run RUN
      the same in the folder that a failed run with --keep left

  heatpipe route on|off
      have the commands that a project calls heavy go to the machine by themselves, or no longer. HEATPIPE=off in front of
      one runs it here
  heatpipe why -- <command...>
      where that command would run, and because of what

  heatpipe status [--json]
      a live page: what runs where, each machine there was, and what the last 30 days say; q leaves it.
      In a pipe, a short text: the machine, what runs, what this month has cost, and anything that needs you

  heatpipe status --follow
      for a program that shows it: all of it in one line of JSON, and another whenever something has changed

  heatpipe stop RUN
      stop a command, as Ctrl-C where it was started

  heatpipe down [--force] [MACHINE]
      delete the machine now

  heatpipe remove [--force] ACCOUNT
      take heatpipe off a machine of your own again

  heatpipe allow [ACCOUNT]
      let this one repo, whose owner no account lists, run in an account you have

  heatpipe watcher on|off [ACCOUNT]
      a small program on your own Cloudflare that deletes a machine this laptop left behind, also while it stays off.
      It looks every 30 minutes. "on" once more brings it up to date

  heatpipe base build
      pack the project's main branch, packages and caches on the machine

  heatpipe image rebuild [ACCOUNT]
      have the next machine made from plain Ubuntu instead of the saved image

The exit code is the command's own, or 125 when heatpipe couldn't run it.`;

async function main(args: string[]): Promise<number> {
  const [first, second, ...rest] = args;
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
  if (first === "route") return routeCommand(args.slice(1));
  if (first === "why") return whyCommand(args.slice(1));
  if (first === "caught") return caughtCommand(args.slice(1)); // (the stand-ins call it)
  if (first === "check") return checkCommand(); // (a timer runs it)
  if (first === "daemon") return runDaemon().then(() => 0); // (heatpipe starts it itself)
  if (first === "base" && second === "build") return buildBase(rest);
  if (first === "--help" || first === "-h" || first === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  throw new UsageError(HELP);
}

// `heatpipe run … | head`: the reader has what it wanted, so there is nothing to say.
process.stdout.on("error", () => process.exit(0));
const args = process.argv.slice(2);
// Rules may have changed since the last command: a new one may have a word that no stand-in looks for yet.
const fresh = args[0] === "daemon" || args[0] === "check" ? null : refresh().catch(() => {});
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
