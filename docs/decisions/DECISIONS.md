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

28 Dec 2026, active. Cloud tokens can't be limited to one machine, so a machine can't delete itself. The laptop deletes machines, by a
daemon, a hook before sleep and a separate timed check. Any always-on service that also cleans up is an extra, never relied on.

## D-6: Bun and TypeScript, with git, SSH, squashfs and overlayfs doing the hard parts

28 Dec 2026, active. Start-up is 6-13 ms and the time that matters is in git, the network and the kernel. No custom file sync, network
server or container runtime.
