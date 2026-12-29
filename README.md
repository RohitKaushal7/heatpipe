# heatpipe

Runs heavy commands on a cloud machine, or on a desktop of your own, as if it were part of your laptop.

```sh
heatpipe run -- pnpm test
heatpipe run --with ~/scratch/film --out film.mp4 -- node render.mjs
```

The exact folder you're in, uncommitted edits included, is on the machine a fraction of a second later. The command runs
there; its output, exit code and results come back. Any command works, from any folder, with or without git.

The machine is there when a command needs one and gone ten minutes after the last. You pay for the time in between.

## Setting it up

You need [Bun](https://bun.sh), git, ssh, and a DigitalOcean account or a Linux machine of your own.

```sh
bun install && bun run link     # puts heatpipe in ~/.local/bin
cd ~/code/your-project
heatpipe init
```

`init` asks for a DigitalOcean token, suggests a machine, recognises your project (pnpm, npm, Bun, Cargo, Go or Python), and
stays until one of the project's own commands has run on the first machine. That takes about four minutes. Run it again in
the next project, and it only asks about that one. If it was interrupted, it goes on where it was.

Only work of the GitHub owners you name may go to an account. For a single repo of someone else's there is `heatpipe allow`.

## Every day

|                                    |                                                                   |
| ---------------------------------- | ----------------------------------------------------------------- |
| `heatpipe run -- <command>`        | the command, there                                                |
| `heatpipe run --keep -- <command>` | if it fails, its folder stays for an hour to look into            |
| `heatpipe shell`                   | a terminal in a copy of your folder                               |
| `heatpipe why -- <command>`        | where a command would run by itself, and because of what          |
| `heatpipe status`                  | a live page: what runs where, every machine, and the last 30 days |
| `heatpipe down`                    | delete the machine now                                            |
| `heatpipe remove ACCOUNT`          | take heatpipe off a machine of your own                           |

With routing on, heavy commands go there by themselves: `pnpm test` is enough, for you and for agents. `heatpipe init` proposes which, and
`heatpipe route on` and `off` switch it. [docs/routing.md](docs/routing.md) has it all.

`heatpipe status` in a terminal is a page to look at and to act from: [docs/status.md](docs/status.md) says what its numbers mean.

`heatpipe help` lists the rest. Exit code 125 means heatpipe couldn't run the command; anything else is the command's own.

Close the lid or lose the network during a run, and it goes on; the command picks it up again when you're back. What happens
to a machine when you don't come back is in [docs/machines.md](docs/machines.md), with what it can cost.

The project's own tool versions are in a run's PATH, so `mise exec -- pnpm test` is the same as `pnpm test` there.

A run's `/tmp` and home start empty every time. If a tool keeps a cache there (tsx uses `/tmp/tsx-7700`), name it under
`kept` in the project's configuration, or it is rebuilt on every run. [examples/](examples) shows what else can be set.

## What it never sends

New files that look like secrets (`.env`, keys), whatever git ignores, new files whose names aren't UTF-8, and more than 50 MB
without being told to. It says which files it left out, but for the ignored ones. Nothing is
ever written in your `.git`. The cloud token stays in your system's keychain and never goes to a machine.

Files arrive byte for byte, line endings included. Submodules, Git LFS and content filters aren't supported yet and are refused.

## What comes back

With `--out`, whatever the command made or changed at that path. If you edited one of those files while the command ran, yours
stays and the run's version is put beside it as `<name>.from-heatpipe`.

## A machine of your own

A desktop at home can run your commands too, or before a cloud does: `heatpipe init --host desk`, with its name in `~/.ssh/config`. It needs Linux on
x64 and Docker. heatpipe lives in one container there, with limits you set, and a command can't reach that machine's own services or your network.
When it is off, the next account takes over. [docs/own-machines.md](docs/own-machines.md) has the rest.

## Working on it

`bun run test` needs nothing else. `bun run test:machine` runs the machine's side in local Docker containers. Start with
[PRODUCT.md](PRODUCT.md), [CONTEXT.md](CONTEXT.md) and [the decisions](docs/decisions/DECISIONS.md).
