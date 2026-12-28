# Product

## What it is

A laptop's CPU is the bottleneck when several coding agents work at once: tests, type checks, renders and builds pile up, the
machine overheats and slows down, and the agents wait. heatpipe moves that work to cloud machines, the way an external GPU
takes over graphics.

## Who it's for

One developer and their agents, on a laptop with a slow uplink, renting machines by the second. Not a team service.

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
