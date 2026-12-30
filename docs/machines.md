# Machines: when they start, when they are deleted, and what they cost

This page is about cloud machines. The numbers are for DigitalOcean; [oracle.md](oracle.md) says what is different at Oracle Cloud. For a machine that
you own, see [own-machines.md](own-machines.md).

## When a machine is started

heatpipe starts a machine when a command needs one and there is none. Each account has one machine at a time, and all of its projects share it, unless you
[allow more](#more-than-one-machine). Otherwise a second one is only started while the first is being deleted or can't take the command, because it doesn't
answer or is too old. Too old means that a run of the maximum length might not finish before the machine is 23 hours old. For that time, there can be one more
machine than the setting allows.

| It starts from                                                  | Takes about |
| --------------------------------------------------------------- | ----------- |
| the saved image                                                 | 45 s        |
| plain Ubuntu, the first time and after `heatpipe image rebuild` | 3 minutes   |

heatpipe doesn't start a machine if the monthly limit (`monthly_limit`) is reached, or while there is a machine that it can't delete.

## When a machine is full

Commands on a machine run at the same time as long as there is room for them. A command waits if the machine doesn't have enough free memory for it, or if
it and the running commands together would use more than one and a half times the machine's cores. While it waits, it tells you why, where it is in the
queue and about how long it will take:

```
heatpipe: waiting for room on the machine: needs about 13 GB, 5 GB free. 2nd in line, about 3 min
```

- **It runs your files as they were when you pressed Enter**, even if you edit, commit or switch branches while it waits.
- **First come, first served.** A command that fits may go ahead of one that doesn't, but for no longer than two minutes. After that, the room is kept
  for the one that has been waiting.
- **Small commands don't wait**: those that took less than 20 seconds and less than 2 GB in their last three runs. `heatpipe shell` doesn't wait either.
- A command that needs the whole machine, or more, runs when nothing else but small commands does.
- Ctrl-C takes it out of the queue. If the laptop goes to sleep, the queue continues when it wakes up.

heatpipe knows how much a command needs from its earlier runs on a machine: the most memory of the last three, and the most cores of the last ten, because a
run that had to share a busy machine got fewer cores than it could have used. If a command uses all the CPUs it can get, as many test runners do, heatpipe
expects it to need more on a machine with more CPUs, and less on a smaller one. If the command has never run, heatpipe uses what is usual for commands with the same
rule, or else a quarter of the machine. After a minute it goes by what the command is really using, unless all cores are busy. `--cpus N` counts as N
cores.

If a command runs out of memory anyway, the kernel stops one of its programs. heatpipe tells you how much memory the run had, and the next time it waits
until there is more. It never runs a command again by itself.

## More than one machine

**One machine is nearly always enough**, and waiting a few minutes is cheaper than a second machine. We recommend leaving this as it is. If you often have to wait for a
long time, you can allow more in `config.toml`:

```toml
[accounts.work]
max_machines = 2         # how many machines this account may have at a time (1 unless you change it)
extra_after = 5          # start another one when a command would have to wait this many minutes
extra_idle_minutes = 2   # delete it after this many minutes without use
```

heatpipe starts another machine if a command has waited for a minute and would have to wait for another `extra_after` minutes, going by how long the running
commands usually take. It starts one at a time, tells you, and stays within the monthly limit. The first machine still gets every command that it has room for, so
the extra one runs empty first. It is then deleted without being saved. If the first one goes before it, the extra one takes its place and is treated like any
other machine.

If the cloud refuses, for example because your account can't have more machines, heatpipe tells you once and asks again after ten minutes at the earliest. In the
meantime, waiting commands still start as soon as there is room.

`extra_after` also counts if your [own machines](own-machines.md#when-your-machine-is-full) are full and the cloud account after them has no machine up.

## When a machine is deleted

- **After ten idle minutes** (`idle_minutes`), or two for an extra machine (`extra_idle_minutes`). A machine isn't idle while a command is running, a result hasn't been fetched yet, `--keep` is holding
  a folder, or a project's base (its installed packages and caches) is being built. If the machine has something that the last saved image lacks,
  heatpipe saves it as a new image first, unless it is an extra one. That takes a minute or two and costs about a cent.
- **As soon as nothing uses it** while heatpipe is off (`heatpipe off`).
- **Right away** if you run `heatpipe down`, or if heatpipe finds the machine switched off.

A single run can take up to 6 hours (`max_run_hours`). `--max` changes that for one run, up to 22 hours.

## What deletes it

Any part of heatpipe can fail, so there are several that can delete a machine. They all follow the same rules:

1. **The daemon** on your laptop, which runs as long as there is a machine.
2. **The check**, a system timer that runs every 15 minutes and when the laptop wakes up. It still works if the daemon has crashed or hangs, and it
   waits two minutes longer than the daemon does.
3. **The sleep signal.** When you close the lid, heatpipe tries to delete an idle machine in the tenth of a second before the network goes down. That
   request doesn't always get through.
4. **The machine itself** shuts down if it stops hearing from your laptop: ten minutes after its last use, or, if you have the watcher, after an hour
   when a command is running. A machine that is shut down still costs money until it's deleted, which is what the watcher is for.
5. **The watcher**, which is optional: a small program in your own Cloudflare account that looks every 30 minutes.

**heatpipe only deletes what it made.** Your laptop deletes a machine or an image only if it is in heatpipe's own record, and the name, id and tag in
the cloud all match that record. If the record is lost, `heatpipe status` lists the machines with your laptop's tag, and you can delete one by typing
its name.

If the cloud refuses to delete a machine, for example because the token was revoked, you get a notification every hour with a link to the cloud's
page. heatpipe tells the machine to shut down, and doesn't start another one.

## If your laptop goes to sleep

|                             | With the watcher                                                                        | Without the watcher                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Lid closed, nothing running | deleted within about 40 minutes                                                         | deleted right away if the last request got through, otherwise when the laptop is back                      |
| Lid closed during a run     | the run continues for up to an hour, and the machine is deleted within about 95 minutes | the run continues for up to an hour and its result is kept, and the machine stays until the laptop is back |

If a 16-CPU machine stays on for a 14-hour night, that costs about $7 without the watcher. With it, the most is about $0.80.

## The watcher

`heatpipe init` offers to set it up. You can add it later with `heatpipe watcher on`, and remove it with `heatpipe watcher off`. Each cloud account
needs its own watcher, and so does each laptop. Cloudflare's free plan has room for five.

- It deletes machines that have your laptop's tag and one of heatpipe's names, and that are switched off or more than a day old. It leaves a machine
  alone if something was done to it in the cloud in the last ten minutes, because it may be in the middle of being saved. It looks twice, half a
  minute apart, because a machine switches itself off just before the laptop has it saved.
- It has its own token, which can read and delete droplets and nothing else. **That token can delete any droplet of the team, not only heatpipe's**,
  because DigitalOcean can't limit it further. It is stored as a secret at Cloudflare and nowhere on your laptop. Turn on two-factor login for that
  Cloudflare account.
- Once a day the daemon asks the watcher if its token still works. If it doesn't, you get a notification, and `heatpipe status` shows it.

## What it costs

`heatpipe status` calculates costs from the cloud's own prices: each machine by the second, plus the saved images. heatpipe keeps the last two images,
which cost $0.06 per GB per month. An image with a large project's packages and a browser is 8.6 GB, so two of them cost about $1 a month.

Once you've used 80% of the monthly limit, heatpipe reminds you once a day. A machine that is up when the limit is reached keeps running until it's
idle, so a month can end a few dollars over.

## Who can see what runs there

Anyone with access to the cloud account can get into its machines and images. That's why each account lists whose projects may run in it, and why
`heatpipe allow` asks you to type the repo's name.

## Timings

Measured on 29 December 2026 with a private pnpm monorepo of 7,300 files, a 16-CPU machine 78 ms away, and a laptop on Wi-Fi:

|                                                                                                  |                                                             |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `heatpipe init`, with the token ready, until the project's type check had run on the machine     | 4 min 51 s                                                  |
| From pressing Enter until the command starts, after an edit, with a machine up (median of 10)    | 0.28 s                                                      |
| Changing a line and running a small test (median of 6; it was 2.94 s in the first version)       | 2.52 s                                                      |
| Running a command when there is no machine but a saved image (median of 3)                       | 45 s                                                        |
| The first start from an image that was just made                                                 | 54 s                                                        |
| Saving a machine as an image, 8.6 GB                                                             | 80 s                                                        |
| All of heatpipe on the laptop stopped, machine idle: until it shuts down, and until it's deleted | its idle time plus 5 s, and the next time the watcher looks |
| Only the daemon stopped, machine idle: until the check deletes it                                | the next time the check runs, within 15 min                 |

We haven't measured how often the delete that is sent when the lid closes gets through.
