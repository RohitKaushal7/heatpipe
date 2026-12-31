# The status page

`heatpipe status` opens a live page in your terminal. It shows which command is running on which machine, what each machine has been doing, and a
summary of the last 7 or 30 days. In a pipe, with `NO_COLOR` set, or in a window smaller than 80 by 24, it prints a short text instead. `heatpipe
status --json` prints everything for use in a program. [DESIGN.md](../DESIGN.md) explains how the page looks and why.

Keeping the page open doesn't keep a machine alive, and it asks the cloud for news at most once a minute.

## Now

This screen shows your laptop, a line to each machine, and under each machine the commands that are running on it or waiting for it. If a machine is
[full](machines.md#when-a-machine-is-full), the commands that wait for room are in a list below, in the order in which they will start.

| On the page                       | What it means                                                                                                                                                                                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a square                          | one core, coloured by its load over the last second. In a small window, or with more than 48 cores, a square stands for several cores                                                                                                                                        |
| `cpu`, `ram`                      | the whole machine over the last two and a half minutes. `ram` is the memory that isn't available to a new program                                                                                                                                                            |
| `6.6 cores  4.9 GB` next to a run | what the run is using, including everything it has started, even processes that only lived for a moment. The memory is what its processes don't share with others                                                                                                            |
| the same next to a finished run   | its average number of cores, and the most memory it used                                                                                                                                                                                                                     |
| `waits for the machine`           | the machine is starting. `waits for the packages` means that a base (the project's installed packages and caches) is being built, and `on its way` that the folder is being sent                                                                                             |
| `needs`, `starts`                 | in the list "Waiting for room": how much memory the command is expected to need, and in about how long it will start. `for CPUs` means that the machine has the memory but its cores are busy, and `for its turn` that the room is kept for a command that has waited longer |
| `apps/web` after the project      | the folder the command was started in, seen from the project's root. Nothing is there for a command at the root. A long one is shortened to its last parts. Where there is no room for both, a running command shows its folder instead of its project                       |
| `on main` after a command         | its branch. It is only shown in a wide window, and while the page has commands from more than one checkout of the project, for example from two worktrees                                                                                                                    |
| `--cpus 4` after a command        | it was started with that option and may only use 4 CPUs, so its numbers can't be compared with those of a run that had the whole machine. heatpipe never limits a command by itself                                                                                          |
| `extra` next to a machine's size  | it was started because the first one was full, and is deleted sooner. See [machines.md](machines.md#more-than-one-machine)                                                                                                                                                   |
| `on laptop`                       | a heavy command that ran on the laptop, with the reason                                                                                                                                                                                                                      |
| `Load spared`, `5.9h (44m)`       | processor time used on machines, today and since the first of the month. In brackets, about how long that would have kept all of the laptop's cores busy. A machine's cores aren't as fast as the laptop's, so it is an estimate                                             |
| `61°`                             | the temperature of the laptop's processor, if the system reports it. Above 70 the line below it turns red                                                                                                                                                                    |

Commands have short names here. `bash -c export A=1; time pnpm test` and `mise exec -- pnpm test` both show up as `pnpm test`. Above a command's
output you can see it as it was typed, as far as it fits in the window.

Press `↵` on a command to see its whole path and its branch above its output. For one that waits for room you also see its place in the queue. For one that stayed on the laptop you see the whole reason. Runs from
before heatpipe recorded the folder don't have these.

Problems that only you can fix are at the top in red: a machine that can't be deleted, one that heatpipe has no record of, a token that no longer works, or a base that can't be built. If
the daemon hasn't answered for five seconds, every screen says so, and the page stops looking live.

## Machines

This screen lists the machines that are up, followed by the ones that are gone, grouped by day. Each machine has a line that begins when it was
created and shows when it was starting, how busy its cores were, and when it was idle. All lines have the same scale, which goes up to the longest one
on the screen. For a machine of your own, you see only the most recent part. If you have several cloud accounts, each machine's account is shown here and
on Now. In that case the cost at the top right is given for each account, or in a small window only for the one closest to its limit.

At the top, each cloud account has a line with its saved images and what keeping them costs: the price per GB, and in brackets about how much that is
a month for all of them together. DigitalOcean accounts keep the newest two. At Oracle the first 200 GB are free, which isn't taken into account here.

Below the list you see what happened to the machine you've selected and what ran on it. Below that is how long cold starts took over the last 30 days,
both from the saved image and from plain Ubuntu.

A `–` means that the value wasn't recorded. heatpipe has recorded start times, cores and memory since 29 December 2026.

## History

This screen has one column per day. From top to bottom it shows the date, how busy each hour was, what the day cost, and how long the five heaviest
commands took.

- **Heaviest** is measured in processor time. Two commands count as the same if they have the same text, or if routing treats them as the same.
- **typical** is the median of the successful runs. **trend** compares the last three days with the days before, and needs at least five runs on each
  side.
- **Load spared** is the processor time used on machines. In brackets is about how long that would have kept all of the laptop's cores busy, as on Now.
- **Cost** is the machines' time plus the saved images, at $0.06 per GB per month spread over the days. The first line is the sum. In a wide enough
  window, the times beside the amounts say for how long machines were starting, idle and running. Two machines at once count twice. The amount above
  a day is that day's cost. With 30 days it is only shown for the most expensive day and the selected one. The total at the top right counts an image's
  whole month from its first day, so it's slightly higher than the days added up. For images from before 29 December 2026 that no longer exist, the
  cost isn't known.
- Commands that ran on the laptop aren't part of these numbers, and `heatpipe shell` isn't listed as a command.

The sentences at the bottom are calculated from the record, and only appear once there are at least 20 runs. What they say about idle time matches
what Config says.

## Config

This screen shows how heatpipe is set up: a list of your accounts, your projects and this laptop on the left, and everything about the selected one on
the right. The page only shows things. To change something, press `e`, which opens the file it is written in: the project's own file, or `config.toml`
for an account or the laptop. The page reads the files again every ten seconds.

In the list, "suggestion" next to an account means that another idle time or machine size would suit you better, and "needs you" means that something is
wrong. In a narrow window these are a green and a red dot.

- **An account** shows this month's cost and where it is heading, the idle time and machine size with the suggestions described below, how your longest
  run compares to the longest one that is allowed, who may use the account, this month's machines, the saved image and which projects are prepared in it,
  the watcher, and where the token is kept. Your own machine shows whether it is connected and what commands may use of it.
- **A project** shows its repository or folder, the accounts it goes to in the order they are tried, and its runs in the last 30 days. Then each
  command that is routed, with how often it ran on a machine and on the laptop, and the typical time of those that succeeded. Then what it is prepared
  with, its tools, which files aren't sent, and which variables are.
- **This laptop** shows whether routing is on, why heavy commands stayed on the laptop, what a minute of waiting counts as, whether output is kept, when
  the check last ran, and where the configuration and the record are. A reason is only listed if it came up at least five times in one project and you can
  change it: with a line in the project's configuration, by using a shell that has read heatpipe's hook, or by changing the version of ffmpeg.

The page never shows the value of a token, or of a variable that is passed on or that a command in these files sets. It only shows where the token is and
what the variables are called.

A project with a `heatpipe.toml` in its own repository appears once it has run with a version of heatpipe that notes the folder (from 29 December 2026).
Projects whose configuration heatpipe doesn't find, mostly because they have none, are listed by name under "Also ran". If the window is too low for everything, the page leaves out the least
important lines and says how many.

### Suggestions

For each cloud account the page suggests which idle time and which machine size would suit the way you work. It shows you the line for `config.toml`, and
nothing changes until you add it yourself. Everything is calculated on your laptop, from heatpipe's own record.

**How it works.** heatpipe replays your last 30 days with each of the other possible values, and works out what the machines would have cost and how
long you would have waited for them. A value is only suggested if cost and waiting together would have been lower. A minute of waiting counts as 20
cents, or as whatever you set as `waiting_costs` at the top of `config.toml`. So a suggestion can cost more money but save waiting time, or the other
way round. The line below it shows both, per month.

- **Idle time.** A pause is counted from the end of the last run until the next command asked for a machine. After a cold start, that is when the new
  machine was created. If a machine was deleted for another reason, for example because the laptop went away, heatpipe assumes that it would have been
  deleted then with any idle time. Waiting only counts if someone really waits: short routed commands run on the laptop while a machine starts, and
  routed commands never wait longer than 75 seconds.
- **Machine size.** A smaller machine is ruled out if any single minute used more than 90% of the memory it has. If a minute used more cores at any
  moment than the smaller machine has, heatpipe assumes the worst, which is that the whole minute would have been slower. This makes heatpipe lean
  towards the machine you already have.

**How sure it is.** heatpipe reshuffles your days a thousand times, using some twice and leaving others out, and checks how often the suggestion still
wins. "Sure" means in at least 95% of them, "likely" in at least 80%. Below 80% the page says "not sure yet". If the difference is under 5% or $1 a
month, it says "fits you". With fewer than 7 days of data it says "learning".

**What it can't tell you:**

- Whether a bigger machine would be faster. It can only tell you that all cores are often busy.
- How much disk space your work needs. A smaller machine has a smaller disk.
- What happens if you change both settings at once. Each one is judged as if the other stays the same.

After you switch to a smaller machine, only the minutes on that machine and on larger ones count.

## Keys

|                     |                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| `1` to `4`, `tab`   | switch between the screens                                                                               |
| `↑` `↓`, or a click | select a run, a machine, a command, or an account or project                                             |
| `↵`                 | show where the selected run was started, and its output, live if it's still running                      |
| `x`                 | stop it, like Ctrl-C in the terminal it was started from. It ends in its own way, with its own exit code |
| `d`                 | on Machines: delete the machine, like `heatpipe down`                                                    |
| `s`                 | open a shell in the folder of a run that failed with `--keep`                                            |
| `←` `→`, `r`        | on History: select a day, and switch between 7 and 30 days                                               |
| `t`                 | turn heatpipe off, or on again, like `heatpipe off` and `heatpipe on`                                    |
| `e`                 | on Config: open the file that the selected account or project is written in                              |
| `esc`, `q`          | clear the selection, quit                                                                                |

`x` and `d` ask for confirmation, and only `y` confirms. The page only lists the keys that do something at that moment.

## Showing it in another program

`omarchy-heatpipe` uses the following to show heatpipe in a desktop's bar, and any other program can do the same.

- **A file to watch**: `heatpipe.json` in your runtime folder (`$XDG_RUNTIME_DIR`), which is kept in memory and which only you can read. The daemon
  writes it whenever something changes. It contains the state (starting, running, idle, or needs you), the load of the cores as six numbers, one
  running command, how many commands wait for room, and the time when the machine will be deleted. While a machine is up, the file is also written at least every 10 seconds. So if it
  says that a machine is up but is more than 30 seconds old, the daemon that wrote it is gone. While no machine is up, nothing is written.
- **`heatpipe status --follow`**, for as long as someone is looking closely. It prints one line of JSON with each machine, its account, cores and
  commands, the day in steps of five minutes, the latest commands and what each account has cost this month. When any of that changes it prints another
  line, at most once a second. It doesn't start a daemon, and it ends when the program that started it ends.
- **`off` in `~/.local/share/heatpipe`** (or in `$XDG_DATA_HOME/heatpipe`): this file is there while heatpipe is turned off, and only then. It is
  there after a restart too, when no daemon has run yet.
- **`heatpipe stop RUN`**, **`heatpipe down --force MACHINE`**, **`heatpipe off`** and **`heatpipe on`**, for buttons.

`src/status/glance.ts` defines the format of both. The field `v` goes up when there is a change that readers have to know about.

## What is stored, and for how long

Everything is stored on your laptop, in heatpipe's state folder, which only you can read.

- **Runs, machines and minutes** are kept forever. A run is one line, and so is each minute of a machine. A machine that is up for ten hours a day
  adds about 13 MB a year. The first 2,000 characters of each command are stored, including anything secret that was typed in them.
- **The last ten folders each project was run in**, so that the page can find a `heatpipe.toml` there.
- **The output of a run** is kept for a week: the last 200 lines, up to 256 KB. It can contain secrets, for example if a test prints them. To store no
  output and delete what is there, set `keep_output = false` at the top of `config.toml`. The output of `heatpipe shell` is never stored.

## What it uses

Measured with `bun bench/status.ts` on a laptop with an Intel Core Ultra 7, in a window of 123 by 38:

|                          | First picture after | Share of one core | Memory |
| ------------------------ | ------------------- | ----------------- | ------ |
| Now, three busy machines | 75 ms               | 4.2%              | 76 MB  |
| Now, nothing running     | 43 ms               | 1.5%              | 64 MB  |
| Machines, History        | 30 to 45 ms         | 1.5%              | 75 MB  |
| Config                   | 34 ms               | 0.9%              | 70 MB  |

Other heatpipe commands don't load any of this.
