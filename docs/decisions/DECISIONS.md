# Decisions

## D-1: Our own small core, not Crabbox or a fork of it

28 Dec 2026, active. Crabbox (MIT) does much of this and supports many providers. It keeps one copy of a repo per machine, checks
every file with rsync for private repos, and has no cache disk, fork or usage records on DigitalOcean. Forking means changing
the core of a 363,000-line Go program that moves fast. We build a small core and reuse its safety ideas with credit.
**Stop rule:** if the first working slice doesn't get from an edit to a finished test in at most half of Crabbox's time on the
same machine, we stop and use Crabbox.

**Result, 28 Dec 2026: we go on.** Ten rounds each, taking turns, on one 16-CPU machine 77 ms away, with a private 7,300-file pnpm
monorepo: change a line, run a small test. heatpipe's median was 4.68 s, Crabbox 0.85.1's 11.96 s (2.6 times). Afterwards one more
cache folder was named in the project's config, which made heatpipe's 2.94 s. The test alone takes 2.27 s on the machine. Most of
Crabbox's time goes into checking the full file list over the network on every run. `bench/edit-loop.ts` is the measurement.

## D-2: A folder's identity is its git tree hash

28 Dec 2026, active. The laptop takes it with a private index and object store, in about 50 ms for 7,300 files, and never touches the
user's index, stash or branches. The machine works out its own and refuses to start on a mismatch. Folders that aren't git
repos get a private git store, so there is one mechanism.

Files are taken byte for byte: .gitattributes and autocrlf are switched off for this, or a CRLF file would arrive as LF with a
matching fingerprint. The price is that the tree can differ from HEAD's in repos that convert. All of it happens in a git dir of
heatpipe's own that only reads the repo's objects, so the repo's settings and hooks can't change what is sent.

## D-3: The base is one packed file, and each run gets its own layer

28 Dec 2026, active. A squashfs file with overlay layers: 1.5-2 s from disk where copying the files took 26 s, and a new layer in 8 ms.
A run can't be changed by later edits or by other runs. An older base is never wrong, only slower. A folder that doesn't come out
right on the base, or a damaged base, is made once more from nothing.

## D-4: Every run sees the same path

28 Dec 2026, active. `/w/<project>` in its own mount namespace, also reachable at the laptop's path. pnpm refuses to run when its
packages move, and path-keyed caches carry over between machines only this way.

## D-5: Machines never hold a token

28 Dec 2026, active; how machines are deleted is replaced by D-8. Cloud tokens can't be limited to one machine, so a machine
can't delete itself. The laptop deletes machines, by a daemon, a hook before sleep and a separate timed check. Any always-on
service that also cleans up is an extra, never relied on.

## D-6: Bun and TypeScript, with git, SSH, squashfs and overlayfs doing the hard parts

28 Dec 2026, active. Start-up is 6-13 ms and the time that matters is in git, the network and the kernel. No custom file sync, network
server or container runtime.

## D-7: A saved image instead of a cache disk

28 Dec 2026, active. A machine is saved whole before it goes, and the next one starts from that. A separate disk costs money
every hour whether it is used or not, is tied to one region and one machine at a time, and has to be mounted and unmounted.
An image costs 6 cents a GB and month (8.6 GB with a large project's packages and a browser), can start several machines, and
a new machine has everything in place after 45 s. The price: it is as fresh as the last machine, and the save takes a minute
or two after the last run.

What runs left behind is never saved. Caches come only from the warm-up on the main branch, packed beside the base; runs
write to a layer over them. Otherwise one branch's cache could change another's result, days later.

## D-8: When a machine may be deleted, and by whom

28 Dec 2026, active, replaces the deleting part of D-5. One pure function (`verdict` in `src/laptop/rules.ts`) says when, and
the daemon and the check both go by it. One function (`src/laptop/remove.ts`) deletes, and only what is in the record and
matches it by name, id and tag. The machine switches itself off when its laptop is gone, and an optional watcher deletes what
is switched off. `docs/machines.md` has it all.

**Why so many:** each part can fail without a sound, and a forgotten machine costs $360 a month. **Why the sleep signal is
only an extra:** the network is often gone a tenth of a second after it. **Why the watcher is optional:** it needs a token
that can delete every droplet of the team, at a second place.

## D-9: A run belongs to the machine, not to its connection

28 Dec 2026, active. The runner writes output to disk as it comes and sends from there, and a command that lost its
connection asks for the rest from the byte it has. Only an explicit word stops a run. A laptop's connections break all day:
the lid, the train, a change of Wi-Fi. The price: a command killed outright leaves a run behind, so the daemon and the check
have to notice and end it.

## D-10: One machine per account

28 Dec 2026, active. Everything an account's projects need is on it, so a command never waits for a copy, and there is one
thing to delete. One 16-CPU machine takes several agents' test runs at once. Several machines come when that isn't enough,
and then only for runs, not for what they share.

## D-11: Tools through mise, side by side

28 Dec 2026, active. Each version of Node, pnpm, Bun, Go, Rust and Python has a folder of its own, and a run sees only its
project's. What the project's files state counts, read from the files being sent, so a branch with another version gets that
one. mise knows those files and where to download from; writing that ourselves would be a project of its own. It is only on
the machine.

## D-12: A watcher for each cloud account

29 Dec 2026, active. Each cloud account has a Worker of its own, with a token for that account alone, instead of one Worker
for all. One that breaks or leaks concerns one account, and two accounts' watchers can be in different Cloudflare accounts.
The price: each is updated by itself, and each takes one of the five timers Cloudflare's free plan has, for every laptop.
When those run short, it becomes one Worker for each Cloudflare account.
