# heatpipe

[![A laptop's keyboard as a thermal camera sees it, cooling down, and three heat pipes that lead to a machine with 16 cores, 13 of them hot](https://raw.githubusercontent.com/RohitKaushal7/heatpipe/main/docs/images/heatpipe.webp)](https://heatpipe.reuk.dev)

Runs heavy commands on a cloud machine, or on a desktop you own, as if they ran on your laptop.

```sh
heatpipe run -- pnpm test
heatpipe run --with ~/scratch/film --out film.mp4 -- node render.mjs
```

heatpipe copies the folder you're in to the machine, uncommitted changes included, and runs the command there. Once a machine is up, copying takes a
fraction of a second. You get the output, the exit code and the results back. It works with any command in any folder, with or without git.

Commands run at the same time as long as the machine has room for them. When it is full, a command waits for its turn and tells you for how long.

A machine is started when a command needs one and deleted after ten idle minutes. You pay for the time it exists, plus about $1 a month for its saved
images.

## Setup

Your laptop has to run Linux on x64. macOS and Windows aren't supported yet. Use a Linux with systemd: heatpipe has it check every 15 minutes that no machine
was left behind. Without systemd heatpipe works too, but that check is missing.

You need git, ssh, and one of these: a DigitalOcean account, an [Oracle Cloud](docs/oracle.md) account, or a Linux machine of your
own.

```sh
npm install -g heatpipe     # or: bun add -g heatpipe
cd ~/code/your-project
heatpipe init
```

`heatpipe init` connects heatpipe to your account, suggests a machine, detects your kind of project (pnpm, npm, Bun, Cargo, Go or Python), and runs one of
the project's own commands on the first machine to check that everything works. The first time, that last step takes about four minutes, or two at Oracle. In your next
project, `init` only asks about that project. If you interrupt it, run it again and it continues where it stopped.

Each account lists the GitHub owners and the folders whose projects heatpipe may send to it. To allow a single repo of someone else's, use `heatpipe
allow`.

## Everyday use

|                                    |                                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| `heatpipe run -- <command>`        | run a command on the machine                                                  |
| `heatpipe run --keep -- <command>` | same, but if it fails, keep its folder for an hour so that you can look at it |
| `heatpipe shell`                   | open a terminal in a copy of your folder on the machine                       |
| `heatpipe why -- <command>`        | show where a command would run, and why                                       |
| `heatpipe status`                  | live page with running commands, your machines and the last 30 days           |
| `heatpipe down`                    | delete the machine now                                                        |
| `heatpipe remove ACCOUNT`          | remove heatpipe from a machine of your own                                    |

With routing on, you don't have to type `heatpipe run`. Heavy commands such as `pnpm test` go to the machine automatically, whether you or a coding
agent runs them. `heatpipe init` suggests which commands. See [docs/routing.md](docs/routing.md).

`heatpipe off` keeps everything on your laptop until you run `heatpipe on`.

`heatpipe help` lists all the commands. This is `heatpipe status`, with example projects. [docs/status.md](docs/status.md) explains what it shows.

![The status page in a terminal: two commands run on a 16-core machine, two wait for room, and below them are the last ones that finished, each with its project, folder, cores, memory and time](https://raw.githubusercontent.com/RohitKaushal7/heatpipe/main/docs/images/status.webp)

On [Omarchy](https://omarchy.org), the plugin [omarchy-heatpipe](https://github.com/RohitKaushal7/omarchy-heatpipe) shows in the bar whether a machine is
up and how busy it is, with a panel for its commands and what it has cost.

Exit code 125 means that heatpipe couldn't run the command. Any other exit code comes from the command itself.

You can close the lid or lose the network during a run. The command keeps running for up to an hour, and your terminal reconnects when you're back.
[docs/machines.md](docs/machines.md) explains what happens to the machine if you don't come back, and what that can cost.

On the machine, `PATH` already contains the tool versions that your project asks for, so `pnpm test` and `mise exec -- pnpm test` do the same thing.

Every run starts with an empty `/tmp` and an empty home folder. If a tool keeps a cache there (tsx uses `/tmp/tsx-7700`), list it under `kept` in the
project's configuration, or it will be rebuilt every time. All settings are listed in the files that `heatpipe init` writes, with what each one does. [examples/](examples) shows
them filled in.

## What is never sent

- New files that look like secrets, such as `.env` or private keys
- Files that git ignores
- New files whose names aren't valid UTF-8

heatpipe tells you which files it left out, except for the ignored ones. It also refuses to send more than 50 MB unless you add `--allow-large`.

heatpipe never writes to your `.git`. Your cloud token stays in your system's keychain and is never copied to a machine.

Files are copied byte for byte, line endings included. Submodules, Git LFS and content filters aren't supported yet, and heatpipe refuses repos that
use them.

## What comes back

With `--out <path>`, heatpipe copies back everything the command created or changed at that path. If you edited one of those files while the command
was running, your version is kept and the other one is saved next to it as `<name>.from-heatpipe`.

## Using a machine of your own

A desktop at home can run your commands too, either instead of a cloud or before one is used. Run `heatpipe init --host desk`, where `desk` is its
name in `~/.ssh/config`. It needs Linux on x64 and Docker.

heatpipe runs in a single container on that machine, with memory and CPU limits that you choose. Commands can't reach the machine's own services or
your network. When the machine is off or full, heatpipe uses the next account. See [docs/own-machines.md](docs/own-machines.md).

## Updating and removing it

Install it again to update: `npm install -g heatpipe@latest`. Commands that are running aren't interrupted.

Before you uninstall heatpipe, remove what it made, because saved images keep costing money:

1. Run `heatpipe down`, and `heatpipe watcher off` if you use the watcher. For a machine of your own, run `heatpipe remove ACCOUNT`.
2. In DigitalOcean's control panel, delete the snapshots whose names begin with `heatpipe-`, and the API token that you made for heatpipe. For Oracle, see
   [docs/oracle.md](docs/oracle.md#remove-it).
3. Run `systemctl --user disable --now heatpipe-check.timer`, and delete the three `heatpipe` files in `~/.config/systemd/user`.
4. Remove heatpipe's line from `~/.bashrc` and `~/.zshrc`, and its hook from `~/.claude/settings.json`.
5. Delete `~/.config/heatpipe`, `~/.local/state/heatpipe` and `~/.local/share/heatpipe`. If your system has a keychain, the token is there under the name
   `heatpipe`.
6. Run `npm uninstall -g heatpipe`.

## Working on heatpipe

You need [Bun](https://bun.sh). `bun install && bun run link` builds heatpipe and puts it in `~/.local/bin`.

`bun run test` needs nothing besides `bun install`. `bun run test:machine` tests the machine's side in local Docker containers. To get to know the
code, start with [PRODUCT.md](PRODUCT.md), [CONTEXT.md](CONTEXT.md) and [the decisions](docs/decisions/DECISIONS.md).

`heatpipe --version` says which version you have. The version is the git tag that heatpipe was built from.

## Licence

[MIT](LICENSE)
