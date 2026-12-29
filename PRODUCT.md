# Product

<!-- impeccable:product-schema 1 -->

## What it is

A laptop's CPU is the bottleneck when several coding agents work at once: tests, type checks, renders and builds pile up, the
machine overheats and slows down, and the agents wait. heatpipe moves that work to cloud machines, the way an external GPU
takes over graphics.

## Who it's for

One developer and their agents, on a laptop with a slow uplink, renting machines by the second. Not a team service.

## Positioning

A cloud machine that behaves like an accelerator plugged into the laptop: any command, on the exact folder as it is now, uncommitted
edits included, with no server, account or team behind it. It proves that the files are the same before it runs anything.

## Operating Context

- A person and their coding agents type it in a terminal. Output that an agent reads stays plain text.
- `heatpipe status` is for the person: to see what runs where, and what the last weeks cost and showed.
- The laptop is hot, short of memory and on a slow, breaking connection. Nothing heatpipe does on it may be heavy.
- Machines cost money by the second, in a cloud account that may also hold production.

## What it must always do

1. **Run exactly what's on the laptop.** A machine works out the fingerprint of its own copy and starts only if it matches.
2. **Feel local.** Repeated commands start within 0.3 s of asking.
3. **Take any heavy command, from any folder.** A git repo isn't required, nor is a config file.
4. **Send only what nobody else has.** The laptop's uplink carries edits. Everything else comes from the data centre.
5. **Clean up after itself.** No machine outlives its work. While the laptop comes back, that needs no outside service. For a
   laptop that doesn't, there is an optional watcher on the developer's own Cloudflare.
6. **Never touch what it didn't make.** The cloud account may hold production.
7. **Keep personal things off rented machines.** No logins, tokens, dotfiles or SSH agent.

## What it isn't

A CI system, a place to run agents, a team platform with accounts and a control panel, or a way to run dev servers.

## Evidence on Hand

- Speed, measured on real machines: D-1 in [the decisions](docs/decisions/DECISIONS.md), with `bench/edit-loop.ts` to repeat it.
- There are no users besides the author yet, so no testimonials, customers or usage numbers to show.
