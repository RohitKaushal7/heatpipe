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
max_send = 10            # MB of files it names that the machine lacks: with more, it runs on the laptop
```

A rule is the command as you'd type it. `pnpm run test`, `mise exec -- pnpm test` and `pnpm --filter shop test` are all `pnpm test`, and `npx tsc`,
`pnpm exec tsc` and `node_modules/.bin/tsc` are all `tsc`. The rule's words have to be there in this order with nothing but options between them, and
`*` stands for anything within a word. `--watch`, `--help` and `--version` never go.

What a program starts by itself isn't caught: a script that calls ffmpeg from inside Node counts by its own rule or not at all.

## Where it runs

The first line that fits:

|                                                                | Runs                                         |
| -------------------------------------------------------------- | -------------------------------------------- |
| Something it needs can't go along (below)                      | here                                         |
| A machine is ready for the project                             | there                                        |
| None is, and it took less than `here_under` last time          | here, while a machine starts                 |
| None is, and it took longer or was never seen                  | there if one is ready within 75 s, else here |
| None can be had: offline, the month's limit, the cloud refuses | here                                         |

"Last time" is the same command in the same folder, wherever it ran. If there was none, it is what three quarters of the last 20 commands of
the same rule stayed under. `here_under = 0` always waits for a machine, and a very large number never does.

`heatpipe why -- pnpm test` says where a command would run and because of what, and runs nothing.

## The same result

Until a command has been sent, whatever goes wrong means that it runs here. And it only goes if the machine can have what it needs:

- **Files it names.** One in the project goes along, also when git ignores it. For one outside, its folder goes along if the account lists that under
  `folders`. Anything else, and whatever looks like a secret, keeps the command here.
- **Files it doesn't name.** The machine has what a fresh checkout has, and `needs`. If git ignores others, heatpipe says once which.
- **Variables.** `SLOW_TESTS=1 pnpm test` goes only if `env` names `SLOW_TESTS`. There is no guessing which variables are secrets.
- **Input.** A command that is given a file or a pipe to read runs here.
- **Time zone and language** are the laptop's.

Afterwards the files it made or changed come back, up to 50 MB: all that git doesn't ignore, what it named, and `brings`. These don't:

- Files that start something by themselves, as `package.json`, `.envrc` or `.husky/`, unless they are named. Others can log in to a rented machine, and it must not
  get to run code on your laptop.
- What it deleted. That is said, and stays.
- A file you edited meanwhile stays yours, and the other version lies beside it as `<name>.from-heatpipe`.

## How it works

`~/.local/share/heatpipe/stand-ins` holds small programs named `pnpm`, `node`, `ffmpeg` and so on, and comes first in `PATH`. Each looks for a word of
your rules in what it was called with. Without one it starts the real program, which costs about 3 ms. The folder is no longer in the `PATH` of what it starts,
so nothing is caught twice.
