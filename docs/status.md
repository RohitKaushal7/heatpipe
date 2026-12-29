# The status page

`heatpipe status` in a terminal opens a page that shows which command runs on which machine now, every machine's life, and what the
last 7 or 30 days say. In a pipe, with `NO_COLOR`, or in a window under 80 by 24 it prints a short text instead, and
`heatpipe status --json` gives everything to a program. How it looks, and why, is in [DESIGN.md](../DESIGN.md).

Looking costs nothing but a little of the laptop: an open page never keeps a machine, and asks the cloud at most once a minute.

## Now

The laptop, a line to each machine, and under each machine what runs on it or waits for it.

| What                         | What it is                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| a square                     | one core, coloured by its load over the last second. In a small window, or over 48 cores, several          |
| `cpu`, `ram`                 | of the whole machine over the last two and a half minutes. Memory is what isn't available to a new program |
| `6.6 cores  4.9 GB` of a run | everything it started counts, however short it lived. Its memory is what its processes have for themselves |
| the same of a finished one   | its average over the time it took, and the most memory it had                                              |
| `waits for the machine`      | one is starting. `for the packages`: a base is being built. `on its way`: the folder is being sent         |
| `on laptop`                  | a heavy command that stayed, with the reason                                                               |
| `44 h of work moved off it`  | processor time on machines since the first of the month                                                    |
| `61°`                        | the laptop's processor, where the system says. Over 70 the line under it is red                            |

A command is named by what it is about: `bash -c export A=1; time pnpm test` is `pnpm test` here, and so is `mise exec -- pnpm test`. As it was
typed, it is above its output, as far as the window is wide.

What only a person can put right is at the top in red: a machine that can't be deleted, a token that no longer works, a base that can't
be built. If the daemon hasn't answered for five seconds every screen says so, and nothing looks like now any more.

## Machines

What is up, then what is gone, by day. Each one's life is a line from when it was made, all on one scale: starting, how busy its cores were,
idle. The axis goes to the longest one that is seen, in minutes or hours; of a machine of your own the line is the last part. Below, the
chosen one's runs and what became of it, and how long 30 days of cold starts took, from the saved image and from plain Ubuntu.

A `–` stands for what wasn't noted: heatpipe has kept ready times, cores and memory since 29 December 2026.

## History

One column for each day, from its date down through its busy hours and its cost to how long the five heaviest commands took on it.

- **Heaviest** is by processor time. Commands are the same if their text is, or if routing takes them for the same.
- **typical** is the median of those that went well. **trend** compares the last three days with those before, with at least five runs on both
  sides.
- **Cost** is what the machines' time came to, and the saved images: $0.06 for each GB a month, spread over its days. The sum at the top right
  counts an image with its whole month from the first day on, so it is a little more. What images from before 29 December 2026 cost isn't
  known once they are gone.
- What ran on the laptop is in none of these numbers, and a `heatpipe shell` isn't among the commands.

The sentences at the end are worked out from the record, and there are none with fewer than 20 runs. What History says of the idle time is
what Settings says.

## Settings

Which idle time and which machine size would suit the way you work. It only suggests: it shows the line for `config.toml`, and nothing changes
until you write it there. The path at the end is a link: a click or `e` opens the file. Everything is worked out on the laptop, from the
record.

**How.** The last 30 days are gone through again with each other value: what the machines would have cost, and how long somebody would have
waited for them. Both together have to come to less, with a minute of waiting at 20 cents, or at what `waiting_costs` at the top of
`config.toml` says. So a suggestion can cost more money and save waiting, or the other way round, and the line below it says both, for a month.

- **Idle time.** A pause goes from the end of the last run to when a command asked again, which for a cold start is when its machine was made.
  A machine that went for another reason, as when the laptop left, would have gone then with any idle time. Waiting counts only where somebody
  waits: a command that is routed and short runs on the laptop while a machine starts, and none that is routed waits for longer than 75 seconds.
- **Machine size.** A smaller one is out if a single minute needed more than 90% of its memory. A minute with more cores in use at some moment
  than it has counts as slower by the most that could be. So this errs towards the machine you have.

**How sure.** The days are mixed anew a thousand times, some twice and some left out. "Sure" is what wins in 95% of the mixes, "likely" in 80%. Below
that, or if it is about less than 5% or $1 a month, it says "fits you". With fewer than 7 days it says "learning".

**What it can't know.** Whether a bigger machine would be faster: it only says if all cores are busy a lot. How much disk your work needs: a smaller
machine has a smaller one. What changes if you change two things at once: each is judged as if the other stays. And after you go to a smaller machine, only its own minutes and those of larger ones count.

Below that are three things that need no such calculation: what the month comes to at this pace, the longest run against the longest that is
allowed, and why heavy commands stayed on the laptop, if that happened five times or more and can be changed: by a line in the project's
configuration, by a shell that reads heatpipe's hook, or by the version of ffmpeg.

## Keys

|                     |                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------- |
| `1` to `4`, `tab`   | the screens                                                                             |
| `↑` `↓`, or a click | choose a run, a machine or a command                                                    |
| `↵`                 | what the chosen run has printed, also while it prints                                   |
| `x`                 | stop it, as Ctrl-C where it was started: it ends in its own way, with its own exit code |
| `d`                 | on Machines: delete the machine, as `heatpipe down` does                                |
| `s`                 | a shell in the folder of a run that failed with `--keep`                                |
| `←` `→`, `r`        | on History: one day, and 7 or 30 days                                                   |
| `e`                 | on Settings: open `config.toml`, as a click on its path does                            |
| `esc`, `q`          | let go of what is chosen, leave                                                         |

`x` and `d` ask first, and only a `y` does it. A key is only named when it does something now.

## For a program that shows it

`omarchy-heatpipe` puts heatpipe on a desktop's bar with these, and anything else can.

- **A file to watch**, `heatpipe.json` in the user's runtime folder (`$XDG_RUNTIME_DIR`), which is in memory and which only you can read. The daemon
  writes it when something has changed: whether a machine is starting, running, idle or needs you, how busy six parts of its cores are, one command,
  and when it goes. While a machine is up it is also written at least every 10 seconds, so one that says so and is older than 30 seconds is
  from a daemon that is gone. While none is up, nothing is written.
- **`heatpipe status --follow`** for as long as somebody looks closely: one line of JSON with each machine, its cores and commands, the day in steps of
  five minutes, the last commands and the month's cost, and another line when that has changed, at most every second. It starts no daemon, and ends
  with the program that started it.
- **`heatpipe stop RUN`** and `heatpipe down --force MACHINE` for its buttons.

What is in them is in `src/status/glance.ts`. `v` is raised when a reader has to know of a change.

## What is kept, and for how long

All of it is on the laptop, in heatpipe's state folder, which only you can read.

- **Runs, machines and minutes** stay for good: a run is a line, and so is a machine's minute. A machine that was up for ten hours a day would
  add about 13 MB in a year. Of a command the first 2,000 characters are noted, with whatever was typed in them.
- **What a run printed**: the last 200 lines, at most 256 KB, for a week. It can have secrets in it, as a test's output can.
  `keep_output = false` at the top of `config.toml` keeps none, and removes what there is. A shell's is never kept.

## What it costs

`bun bench/status.ts`, on a laptop with an Intel Core Ultra 7, in a window of 123 by 38:

|                             | first picture | of one core | memory |
| --------------------------- | ------------- | ----------- | ------ |
| Now, three machines at work | 75 ms         | 4.2%        | 76 MB  |
| nothing running             | 43 ms         | 1.5%        | 64 MB  |
| Machines, History           | 30 to 45 ms   | 1.5%        | 75 MB  |
| Settings                    | 30 ms         | 0.7%        | 71 MB  |

No other command loads it.
