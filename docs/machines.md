# Machines: when they come, when they go, and what they can cost

## When one is made

When a command needs a machine and none is there. An account has one machine at a time, shared by all its projects; a second
one only comes up while the first is on its way out or can't take the command (it is too old for it, or doesn't answer).

| It starts from                                                 | Takes about |
| -------------------------------------------------------------- | ----------- |
| the saved image                                                | 45 s        |
| plain Ubuntu, the first time or after `heatpipe image rebuild` | 3 minutes   |

No machine is made when the month's limit (`monthly_limit`) is reached, or while there is one that can't be deleted.

## When one goes

- **Ten minutes after its last use** (`idle_minutes`). In use means: a run is going, a result hasn't been fetched yet, a
  folder is kept by `--keep`, or a base is being built. Before it goes it is saved as an image if it has something the last
  image lacks, which takes a minute or two. That time costs a cent or so.
- **A run may take 6 hours** (`max_run_hours`, or `--max` for one run, at most 22).
- **At once** with `heatpipe down`, or when it is found switched off.

## Who deletes it

heatpipe assumes that any part of itself can fail. So several parts can delete, by the same rules:

1. **The daemon** on your laptop, which runs while there is a machine.
2. **The check**, a timer of your system's, every 15 minutes and on waking. It works when the daemon has crashed or hangs,
   and is two minutes more patient than the daemon.
3. **The sleep signal.** When the lid closes, an idle machine gets its delete in the tenth of a second before the network
   goes. It doesn't always arrive.
4. **The machine itself** switches off when it no longer hears your laptop: ten minutes after its last use, or after an hour
   if a run is going. A switched-off machine is still billed until something deletes it, which is what the watcher is for.
5. **The watcher**, if you want one: a small program on your own Cloudflare that looks every 30 minutes.

**Nothing is deleted that heatpipe didn't make.** The laptop deletes a machine or image only if it is in heatpipe's own
record and the cloud's name, id and tag all match it. If the record is lost, `heatpipe status` names the machines with your
laptop's tag, and a person can delete one by typing its name.

If the cloud refuses a delete, for example because the token was revoked, you get a notification every hour with the link to
the cloud's page, the machine is told to switch off, and no other is made.

## If your laptop stays away

|                             | With a watcher                                                     | Without                                                                                               |
| --------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Lid closed, nothing running | deleted within about 40 minutes                                    | gone at once if the last delete made it out, else when the laptop is back                             |
| Lid closed during a run     | the run goes on for up to an hour; deleted within about 95 minutes | the run goes on for up to an hour, its result is held, and the machine stays until the laptop is back |

Without a watcher a 16-CPU machine left on for a 14-hour night costs about $7, with one at most about $0.80.

## The watcher

`heatpipe init` offers it, `heatpipe watcher on` adds it later, and `heatpipe watcher off` removes it. It fits in
Cloudflare's free plan.

- It deletes machines with your laptop's tag and a name of heatpipe's that are switched off or over a day old. One that had
  something done to it in the cloud less than ten minutes ago is left alone, since it may be in the middle of being saved.
- It has a token of its own that can read and delete droplets, and nothing else. **That token can delete any droplet of the
  team, not only heatpipe's**: DigitalOcean can't limit it further. It is stored as a secret at Cloudflare and nowhere on
  your laptop. Have two-factor login on there.
- The daemon asks it once a day whether its token still works. If not, you get a notification, and `heatpipe status` says so.

## What it costs

`heatpipe status` counts by the cloud's own prices: each machine by the second, and the saved images. The last two are kept,
at 6 cents a GB and month: one with a large project's packages and a browser is 8.6 GB, so about $1 for both. A line says so
once a day from 80% of the limit. A machine that is up when the limit is reached goes on until it is idle, so a month can end
a few dollars over.

## Who can read what runs there

Everyone who may open the cloud account can get at its machines and images. That is why an account names whose projects may
run in it, and why `heatpipe allow` asks a person to type the repo's name.
