# Routing: send heavy commands to the machine automatically

With routing on, you just type `pnpm test`. heatpipe runs it on the machine when that's the better place for it, and you get the same output, exit
code and files as if it had run on your laptop. It works the same way for scripts, git hooks and coding agents.

## Turning it on

`heatpipe init` suggests a list of commands and asks if you want routing. You can also turn it on later with `heatpipe on`. Both add a hook
where it's missing, and ask before they do:

- One line at the end of `~/.bashrc` or `~/.zshrc`. Codex reads it too.
- A `SessionStart` hook in Claude Code's settings, because Claude Code doesn't take its `PATH` from your shell's startup file.

Shells and agents that are already open don't change until you restart them. If heatpipe isn't installed, the line in your startup file does nothing.

## Running on your laptop instead

- **One command:** put `HEATPIPE=off` in front of it.
- **Everything:** `heatpipe off`, or `t` on the status page. It counts for the whole laptop right away, also in shells and agents that are open, and it
  stays off after a restart, until `heatpipe on`.

While heatpipe is off, `heatpipe run`, `shell`, `base build` and `init` stop with exit code 125 and say so, because they need a machine. A command that is
already running on a machine finishes there, and so does one that is waiting for a machine. After that the machine is deleted without the usual idle time. A
folder that you kept with `--keep` is still held for its hour, and `heatpipe shell --run` still opens it.

## Choosing the commands

```toml
# in the project's configuration
env = ["SLOW_TESTS"]     # variables to pass along when they are set

[route]
commands = ["pnpm test", "pnpm typecheck", "node --test", "tsc"]
renders = ["ffmpeg", "node *film*.ts"]   # only sent if the machine has the same ffmpeg version as your laptop
needs = [".env.test"]    # git-ignored files that these commands read
brings = ["coverage/"]   # git-ignored files that they write and that you want back
here_under = 20          # seconds: below this, a command doesn't wait for a machine to start
always_here_under = 5    # seconds: below this, a command always runs on the laptop
max_send = 10            # MB: above this, a command runs on the laptop instead of uploading
```

`here_under` and `always_here_under` go by how long a command took before, as [explained below](#where-a-command-runs). `max_send` counts the git-ignored
files and the outside folders that a command needs and the machine doesn't have.

Write a rule the way you would type the command. heatpipe recognises other ways to type it: `pnpm run test`, `mise exec -- pnpm test` and `pnpm
--filter shop test` all count as `pnpm test`, and `npx tsc`, `pnpm exec tsc` and `node_modules/.bin/tsc` all count as `tsc`. The words of the rule
have to appear in the same order, with only options between them. `*` matches anything within a word.

Commands with `--watch`, `--help` or `--version` always run on the laptop, and so do scripts that end up running something like `vitest watch`. `bun
test` and `bun run test` are two different rules: the first is Bun's own test runner, the second is your script.

For ffmpeg, only video encoding is sent. Extracting a few frames, combining images, working on sound and copying streams take a moment on the laptop,
and uploading the input would take longer. A render that heatpipe hasn't timed yet doesn't wait for a machine to start either.

Once heatpipe has looked at a command, it doesn't look at what that command starts. If a Node script calls ffmpeg, only a rule for the Node command
counts.

## Where a command runs

heatpipe uses the first line that applies:

| Situation                                                                                   | Where it runs                                                  |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Something the command needs can't be sent (see below)                                       | on the laptop                                                  |
| It always takes less than `always_here_under`                                               | on the laptop                                                  |
| A machine is ready for the project and has room                                             | on the machine                                                 |
| The machine is full, and the command took less than `here_under` last time                  | on the laptop                                                  |
| The machine is full, and it took longer, or heatpipe has no times to go by                  | on the machine, [as soon as there is room][full]               |
| No machine is ready, and it took less than `here_under` last time                           | on the laptop, while a machine starts in the background        |
| No machine is ready, and it took longer, or heatpipe has no times to go by                  | on the machine if one is ready within 75 s, else on the laptop |
| No machine is available: you're offline, the monthly limit is reached, or the cloud refuses | on the laptop                                                  |

[full]: machines.md#when-a-machine-is-full

"Last time" is the last run of the same command in the same folder. Runs on the laptop count first, and runs on the machine only if there are none. If
this command has never run, heatpipe looks at the last 20 commands with the same rule and uses the time that three quarters of them stayed under. With
`here_under = 0`, commands always wait for a machine. With a very large number, they never do.

"Always" looks at the last three successful runs of exactly this command, again on the laptop first. Small commands are slower on the machine, because
each of its cores is slower: a type check that takes 2 s on the laptop takes 6 s there, while 121 test files finish in half the time. heatpipe doesn't
start a machine for such a command either.

The 75 seconds are for a machine that is still starting. A command that waits for room on a machine that is up stays in the queue for as long as it takes.

`heatpipe why -- pnpm test` shows where a command would run and why, and whether it would have to wait, without running it.

## Getting the same result

If anything goes wrong before a command has been sent, it runs on your laptop. heatpipe also only sends a command if the machine can have what it
needs:

- **Files the command names.** Files inside the project are sent, even if git ignores them. For a file outside the project, its folder is sent if the
  account lists that folder under `folders`. If the folder isn't listed, or the file looks like a secret, the command runs on the laptop. The same
  goes for links and ffmpeg file lists that came back from a machine, because they could point to anything on your laptop.
- **Files the command doesn't name.** The machine has what a fresh checkout has, plus what you list under `needs`. If git ignores other files in your
  project, heatpipe tells you once which ones the machine doesn't have.
- **Variables.** `SLOW_TESTS=1 pnpm test` is only sent if `SLOW_TESTS` is listed under `env`, because heatpipe doesn't try to guess which variables
  are secrets. The same goes for variables that you exported in this terminal or that mise sets in this folder. `CI`, `NO_COLOR` and others that only
  change how output looks are always passed along. `GIT_…` variables aren't, and heatpipe doesn't mention it.
- **Input.** If a command gets its input from a file or a pipe (`< file`, `cat x | …`), it runs on the laptop. Anything else a script opened for it,
  for example with `exec 3>log`, doesn't exist on the machine.
- **Video.** ffmpeg and the commands under `renders` are only sent if the machine has the same ffmpeg version as your laptop. If a command draws text
  with a font that is given by name (for example `subtitles`, or `drawtext` without a `fontfile`), it runs on the laptop: the machine has few fonts,
  and ffmpeg would use another one without telling you. With `fontfile=`, the font is sent along. If the output file already exists and there is no
  `-y`, the command also runs on the laptop, because ffmpeg would ask before replacing it.
- **Time zone and language** are the same as on your laptop.

When the command has finished, heatpipe copies back the files it created or changed, up to 50 MB: everything that git doesn't ignore, the files the
command names, and what you list under `brings`. For an output such as `frames/%04d.png` or `live.m3u8`, that is every new file in the folder. If all
of it is more than 50 MB, only the files that the command names come back.

Some files are not copied back, and heatpipe tells you each time which ones:

- **Files that can run code by themselves**, such as `package.json`, lock files, `.envrc`, `.husky/` and `CLAUDE.md`. The same goes for links to one
  of these, to a file that was never sent, or to a place outside the project. Other people may be able to log in to a rented machine, and it must not
  be able to run code on your laptop. Links are checked the same way when you use `heatpipe run --out`.
- **Files that look like secrets, and files that git ignores.**

To get one of these back anyway, name it in the command or list it under `brings`. For a link, that has to be the file it leads to. Files that the
command deleted on the machine are not deleted on your laptop, and heatpipe tells you about those too.

heatpipe only replaces a file on your laptop if the machine had that same version. If you edited a file in the meantime, or if it was never sent, your
version is kept and the other one is saved next to it as `<name>.from-heatpipe`. Files that the command names or that `brings` lists are different:
those are replaced unless you edited them during the run.

If one of the files can't be written on your laptop, the others are still copied. The exit code is the command's own, or 125 if the command itself
succeeded.

## How it works

The folder `~/.local/share/heatpipe/stand-ins` contains small wrapper scripts named `pnpm`, `node`, `ffmpeg` and so on, and comes first in your
`PATH`. Each wrapper checks if it was called with a word from one of your rules. If not, it starts the real program, which adds about 3 ms. Whatever a
wrapper starts no longer has that folder in its `PATH`, so nothing is checked twice.
