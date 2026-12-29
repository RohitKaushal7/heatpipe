# Routing: heavy commands go to the machine by themselves

With routing on, `pnpm test` is enough. Whether you, a script, a git hook or an agent types it, it runs on the machine if that is the
better place, and the output, the exit code and the files are the ones you'd have had on the laptop.

## Switching it on

`heatpipe init` proposes the commands and asks. Later: `heatpipe route on`. Both add the hook where it is missing, after asking:

- One line at the end of `~/.bashrc` or `~/.zshrc`. Codex reads it too.
- A `SessionStart` hook in Claude Code's settings, which doesn't take its `PATH` from the shell's start-up file.

Shells and agents that are open already go on as before. `heatpipe route off` switches it off for the whole laptop at once, and
`HEATPIPE=off` in front of a command for that one. Without heatpipe the line does nothing.

## Which commands

```toml
# in the project's configuration
env = ["SLOW_TESTS"]     # variables that go along when they are set

[route]
commands = ["pnpm test", "pnpm typecheck", "node --test", "tsc"]
renders = ["ffmpeg", "node *film*.ts"]   # only with the laptop's own ffmpeg version on the machine
needs = [".env.test"]    # files git ignores that these commands read
brings = ["coverage/"]   # files git ignores that they write and you want back
here_under = 20          # seconds: with no machine up, what took less than this last time runs on the laptop
always_here_under = 5    # seconds: what always takes less than this on the laptop runs there, also with a machine up
max_send = 10            # MB of files it names that the machine lacks and git doesn't track: with more, it runs on the laptop
```

A rule is the command as you'd type it. `pnpm run test`, `mise exec -- pnpm test` and `pnpm --filter shop test` are all `pnpm test`, and `npx tsc`,
`pnpm exec tsc` and `node_modules/.bin/tsc` are all `tsc`. The rule's words have to be there in this order with nothing but options between them, and
`*` stands for anything within a word. `--watch`, `--help` and `--version` never go, and neither does a script that comes to `vitest watch` or the like.
`bun test` and `bun run test` are two rules: the first is Bun's own test runner, the second your script.

Of ffmpeg only what encodes a film goes. A few pictures out of one, pictures put together, sound and copied streams take a moment here, and sending their input
takes longer. A film that nobody has timed yet doesn't wait for a machine either.

What a program starts by itself isn't caught: a script that calls ffmpeg from inside Node counts by its own rule or not at all.

## Where it runs

The first line that fits:

|                                                                | Runs                                         |
| -------------------------------------------------------------- | -------------------------------------------- |
| Something it needs can't go along (below)                      | here                                         |
| It always takes less than `always_here_under`                  | here                                         |
| A machine is ready for the project                             | there                                        |
| None is, and it took less than `here_under` last time          | here, while a machine starts                 |
| None is, and it took longer or was never seen                  | there if one is ready within 75 s, else here |
| None can be had: offline, the month's limit, the cloud refuses | here                                         |

"Last time" is the same command in the same folder, on the laptop if it has run there. If there was none, it is what three quarters of the last 20 commands of
the same rule stayed under. `here_under = 0` always waits for a machine, and a very large number never does.

"Always" is this very command's last three runs that went well, on the laptop if it has run there. Small commands are slower on the machine, whose cores are
slower one by one: a type check of 2 s takes 6 s there, while 121 test files take half the time. Such a command starts no machine either.

`heatpipe why -- pnpm test` says where a command would run and because of what, and runs nothing.

## The same result

Until a command has been sent, whatever goes wrong means that it runs here. And it only goes if the machine can have what it needs:

- **Files it names.** One in the project goes along, also when git ignores it. For one outside, its folder goes along if the account lists that under
  `folders`. Anything else, and whatever looks like a secret, keeps the command here. So does a link, or a list for ffmpeg, that came back from a machine: it could
  lead to anything of yours.
- **Files it doesn't name.** The machine has what a fresh checkout has, and `needs`. If git ignores others, heatpipe says once which.
- **Variables.** `SLOW_TESTS=1 pnpm test` goes only if `env` names `SLOW_TESTS`. There is no guessing which variables are secrets. The same counts for one that
  you exported in this terminal, and for one that mise sets in this folder. `CI`, `NO_COLOR` and others that only change how things are printed
  always go along. `GIT_…` doesn't, and heatpipe doesn't say so.
- **Input.** A command that is given a file or a pipe to read runs here. What else a script opened for it, as with `exec 3>log`, isn't there on the machine.
- **Films.** ffmpeg and `renders` go only if the machine has the laptop's own ffmpeg version. A text that is drawn in a font by its name, as `drawtext` without a
  `fontfile` or `subtitles`, keeps the command here: the machine has few fonts, and would take another without a word. With `fontfile=` the font goes along. Without
  `-y`, a film that is there already keeps it here too, since ffmpeg would ask.
- **Time zone and language** are the laptop's.

Afterwards the files it made or changed come back, up to 50 MB: all that git doesn't ignore, what it named, and `brings`. For `frames/%04d.png` or `live.m3u8` that
is all that is new in the folder. These don't come back, and each time heatpipe says which:

- Files that start something by themselves, as `package.json`, a lock file, `.envrc`, `.husky/` or `CLAUDE.md`, and links that lead to one of these, to a
  file that was never sent, or out of the project. Others can log in to a rented machine, and it must not get to run code on your laptop. Links are looked
  at in the same way in what `heatpipe run --out` brings.
- What looks like a secret, and what git ignores. Naming a file in the command or in `brings` brings it all the same.
- What it deleted.

And it never replaces what the machine didn't have. A file that you edited meanwhile, or that was never sent, stays yours, and the other version lies beside it as
`<name>.from-heatpipe`.

If one of the files can't be written here, the others still come, and the exit code is the command's own, or 125 if that was 0.

## How it works

`~/.local/share/heatpipe/stand-ins` holds small programs named `pnpm`, `node`, `ffmpeg` and so on, and comes first in `PATH`. Each looks for a word of
your rules in what it was called with. Without one it starts the real program, which costs about 3 ms. The folder is no longer in the `PATH` of what it starts,
so nothing is caught twice.
