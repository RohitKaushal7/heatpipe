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

28 Dec 2026, superseded by D-33. Everything an account's projects need is on it, so a command never waits for a copy, and there is one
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

## D-13: Heavy commands are caught by stand-ins in PATH

29 Dec 2026, active. Small programs named `pnpm`, `node` and so on come before the real ones. The other way was to have each agent's hooks
rewrite the command: that has to understand shell text, where a third of the calls with a heavy command held several, it has to be
built for each agent, and people get nothing. The price: a line in the shell's start-up file, a hook of its own for Claude Code, and
3 ms for every command with one of these names. `docs/routing.md` has the rest.

## D-14: When in doubt, a caught command runs on the laptop

29 Dec 2026, active. Nobody typed `heatpipe`, so nobody expects its troubles. Until a command has been sent, any failure means it runs
here. It goes only if the machine can have everything that was seen to matter: the files it names, the variables that were set for
it, the version of ffmpeg. A variable that the project doesn't name keeps it here, whatever it is called: `DATABASE_URL` holds a
password too. The price: a few commands in a hundred stay that could have gone.

What it changed comes back unasked, but not files that start something by themselves. The laptop checks that by its own list,
because others can log in to a rented machine.

## D-15: One number for what the parts say to each other

29 Dec 2026, active. A command, the daemon and a machine's runner of different versions work together as long as `SPEAKS` is the same, and the
newer ones take over when nothing runs. Before, a new version waited until every run of the old one was over, which held up commands of
people who never typed `heatpipe`. A test fails when a message changes, and says when the number has to be raised.

## D-16: The status page is drawn with OpenTUI, pinned

29 Dec 2026, active. It is made for Bun and draws a moving page for 4% of one core. Ink, which more programs use, took 25% for less and
brings React along; Ratatui and Bubble Tea would mean a second program in another language. OpenTUI is young and changes often, so its exact
version is in `package.json`, and only `src/status/page.ts` knows it: every screen is drawn on a sheet of cells of our own, which the tests read as
text. The program is compiled to bytecode, because the page's code would otherwise make every command start 17 ms later. The price: 20 MB
more.

## D-17: The end of what a run printed is kept for a week

29 Dec 2026, active. The machine forgets a run's output as soon as the command on the laptop has it, and an agent's terminal is often gone when a person
wants to know what went wrong. So `heatpipe run` keeps the last 200 lines on the laptop, for this user alone. Output can hold secrets, which is
why it isn't kept for longer, why shells are left out, and why `keep_output = false` turns it off.

## D-18: Settings are suggested by replaying the record

29 Dec 2026, active. `heatpipe status` goes through the last 30 days again with each other idle time and machine size, and suggests what would have come
to less. A rule for each setting would have been simpler, but can't weigh money against waiting; a model that predicts the next command could save
more, but needs weeks of data, is hard to explain, and only pays off if heatpipe changes settings by itself. Waiting has a price, 20 cents a minute
unless `waiting_costs` says otherwise, because by money alone the shortest idle time always wins: a cold start costs under a cent. How sure a
suggestion is comes from mixing the days anew, and since every mix of one day agrees, nothing is suggested with fewer than 7. A bigger machine is
never suggested, because the record can't say how much faster it would have been.

## D-19: The logo is a base with six cores above it

29 Dec 2026, active. It says what heatpipe does, spreading one laptop's work over many cores, and it fills a square, so it sits level with the icons
next to it in a desktop's bar and in a browser's tab. A pipe bent into an `h` was the clearest as a letter, but said nothing of the spreading; a laptop, a
line and four cores said it best, but used half of a square's height. The price: in one colour it looks a little like a keyboard. `DESIGN.md` has the
rules and `brand/` the files.

## D-20: A desktop's bar watches a file, and asks nothing

29 Dec 2026, active. The daemon keeps what a bar shows in a small file in memory, and the bar has the system tell it when that changes. Asking
`heatpipe status` every few seconds would have started a program each time and kept the daemon there all day, and one that goes on running takes 60 MB;
a machine is up for only a few hours. The file holds what the daemon knows anyway, so nothing more is asked of a machine, but for one
question two seconds after a command starts, so that a short one is seen at work too. Everything else comes from `heatpipe status --follow`, which
runs only while a panel is open. The price: the bar's cores are up to 10 seconds old.

## D-21: Clouds that bill by the second, Oracle next

29 Dec 2026, active; Oracle is built. heatpipe makes a machine for ten minutes and deletes it, so a cloud that charges every started hour, as Hetzner and Vultr
do, costs several times its price. Of those that bill by the second, Oracle comes next: 16 CPUs for $0.30 an hour near the author, and there is an account to test
on. Google and AWS follow when there is one there too. A cloud is only offered once it has passed the tests on a real account, because this code deletes machines.
Machines are deleted everywhere, also where a stopped one costs nothing: one way of working, and an image is cheaper to keep than a disk. The price: at Oracle, as at
DigitalOcean, a machine that switched itself off is still billed, which D-25 deals with.

## D-22: x64 only

29 Dec 2026, active. The laptop is x64, and a test that passes on another kind of processor can fail on it. ARM isn't cheaper either: at AWS in Mumbai 16 CPUs are
$0.43 an hour, against $0.37 for x64. The price: no Mac mini, and none of the free ARM machines.

## D-23: On a machine of one's own, heatpipe lives in a container

29 Dec 2026, active. It works on any Linux with Docker, can be limited in memory and CPUs, keeps runs away from the machine's own services and the home
network, and is gone without a trace when it is removed. Setting the machine itself up, as before, needed Ubuntu and root, and a test that asks for `localhost:5432`
would have met the machine's real database. Accounts with the same owner are tried in order, so a desktop that is off gives way to a cloud. The price: Docker has to be
there, and the container needs more rights than most (to mount, and to have a network of its own; it isn't privileged and sees no devices), so it guards
against mistakes, not against attackers. Only `heatpipe init` makes one, so nothing appears on a machine without a person.

## D-24: The website is plain Astro, and says what the program says

29 Dec 2026, active, at heatpipe.reuk.dev. The homepage and the docs are a static site in `site/`, with a `package.json` of its own, deployed by hand to a
Cloudflare Worker that only has files. Fumadocs and Starlight would
have brought a look to work against, for a handful of pages; Vite+ would have doubled Biome and Bun. The docs are read from `docs/` and `README.md`
where they are, so there is no second copy.

"How does it know what's heavy?" runs heatpipe's own rules in the visitor's browser instead of describing them, and a test compares it with the real
`heatpipe why`. The price: `heavy.ts`, `decide.ts`, `known-variables.ts` and `secrets.ts` have to do without what a browser lacks.

## D-25: At Oracle a disk is kept, and a machine can stop itself

29 Dec 2026, active. Measured there: a machine from a saved image lets heatpipe in after 97 seconds, one from a kept disk after 43, because every part of an
image's disk is fetched when it is first read, and the boot loader waits for 67 MB. So what is saved at Oracle is a copy of the machine's disk. A machine starts
from the kept disk itself, and a copy is made just before, for the next. Which disks are kept is only ever read from Oracle, by their mark and by no machine
having them, so nothing is lost if the laptop dies in between. The price: $3 a month for 50 GB, where an image costs $0.20, though the first 200 GB are free;
and only one is kept, not two.

One that switches itself off is billed there as if it were on. Oracle can let a machine act under its own name, so ours may stop themselves, and then only
the disk is billed. They may not delete themselves: that takes more rights, and one that was stopped by mistake can be started again. This takes the place of
the watcher, which stays for DigitalOcean. The price: a machine that hangs completely isn't stopped by anybody until the laptop is back.
If Oracle can't be asked, the machine stays on and asks again every minute, because switched off it would cost the same.

"Not allowed" and "not there" are one answer at Oracle, so a machine only counts as gone when Oracle shows it as deleted, or a list that has to be there lacks it.

## D-26: Questions are asked with Clack's core, in heatpipe's own look

29 Dec 2026, active. `heatpipe init` printed its questions as plain lines, and with Oracle's script in between nobody could follow it. Now it goes from question to
question, and each answer shrinks to a line. `@clack/core` reads the keys and draws again what changed; what it looks like is ours, in `src/setup/guide.ts`.
OpenTUI, which draws `heatpipe status`, takes the whole window and gives it back empty, and a setup should stay in the terminal to be read again, with the first
command's own output below it. Clack's ready-made prompts have a look of their own. The price: two libraries for the terminal, and three places where the guide reaches
into what Clack keeps for itself (to replace a suggested answer, to hold Enter back, and to end a paste), so its version is fixed. Starting any command takes less
than a millisecond longer.

## D-27: Config shows one account or project at a time

29 Dec 2026, active. The page's fourth screen was called Settings and had only the suggestions. It is Config now: a list of accounts, projects and the laptop,
and all of the chosen one beside it. A line for each says too little about a project, and projects drawn under their account take several screens with
three accounts, while a project that may use two accounts has no one place. The price is that nothing is seen of the others, so the list says which of them
has a suggestion or needs somebody.

It stays read-only. A form would have to write into files that people comment and keep in their dotfiles, and `e` opens them. The page reads the files
itself, as it does for `waiting_costs`, so nothing changed between it and the daemon. The record has a project's key but not where it is, so the folders
it was run in are kept too: a repo's own `heatpipe.toml` can't be found otherwise, and the last folder may have been a worktree
that is gone. The value of a token or a variable has no place on the page.

## D-28: Nothing a run writes waits for the disk

30 Dec 2026, active. A database makes sure after every write that the disk has it. On a laptop `/tmp` is mostly in memory, so that costs nothing. On
Oracle's network disk it took 33 ms each time while a machine was new, and 1.3 ms after a quarter of an hour, but most machines are gone by then. The tests of a
project with a database per test took minutes instead of 13 seconds. A run's folder, its home, `/tmp` and
`/var/tmp` are now overlays mounted `volatile`: Linux takes the writes and answers right away when a program asks for the disk. Nothing of a run has to survive
a power cut, since the laptop has it all. Keeping `/tmp` in memory would have been as fast, but large files there would take the memory from the command. A file that is
opened for waiting writes (`O_DSYNC`), which few programs do, still waits. The bases
and the kept caches, which later runs start from, are written as before.

## D-29: A key is packed before it goes into the keychain

30 Dec 2026, active. GNOME's keyring without a password, as Omarchy sets it up, is a text file, and reads `\n` in it as a new line. Oracle's key came back changed a few
minutes after it was stored, when the keyring read its file again. With real new lines in a value, its next write would also have spoiled the file for all other
programs. So what holds anything but plain letters, digits and signs is stored as base64. A DigitalOcean token stays as it is.

## D-30: One switch for all of heatpipe

30 Dec 2026, active. `heatpipe off` and `heatpipe on` replace `heatpipe route off` and `route on`, which only stopped the commands that go to a machine by themselves:
an agent that types `heatpipe run` still started one. Now that is refused with exit code 125, which agents already take as "run it here". It doesn't run the
command on the laptop itself, because `run` promises an exact copy of the folder, and the command would work in the real one. Runs on a machine finish, and the machine then goes without its idle time, but only
if it answers: one that is silent may have a run on it and has as long as ever. The switch has no end time, because the author wanted a plain on and off. It is a file, so the
stand-ins can look at it without starting anything, a desktop's bar can watch it, and it outlasts a restart. The price: with heatpipe off, not even one command can be
sent.

## D-31: Commands take turns when memory or cores run out

30 Dec 2026, active. Every command used to start at once. A command now waits while the machine lacks the memory for it, or while the running ones and it want
more than 1.5 times its cores. Memory alone was the rule for half a day, because Linux shares cores between programs anyway. Measured with 114 test files on 16 CPUs, that isn't
worth it for large runs: alone one takes 111 s, two that share the machine take 250 s each, and one after the other they are done after 111 and 222 s. Three weeks of real commands,
gone through again with these numbers, lose 6.5 hours to one another with turns and 11.6 without. Most of that is from one day with many large runs at once. On quiet days it makes
no difference, but without turns the machine's memory was promised twice 244 times.

Three such runs at once on a machine of 32 GB, by mistake before the queue was in use, took all its memory, and all three failed after five minutes.

What a command needs is read from its earlier runs, and nobody has to write it down. For its cores that is the most of ten runs and not of three: a few that had to share a
machine had 5 cores each instead of 13.6, and would have been let in together again. A command that takes all the CPUs there are, with memory for each, is expected to take more on a larger machine: the same tests had
3.2 GB on 4 CPUs and 13.5 GB on 16. The price: a first run is a guess (a quarter of the machine), and a command that
suddenly needs more can still be ended by the kernel. heatpipe then says so and never runs it again by itself, because it may have changed something
elsewhere. Left out, because they would have saved next to nothing: running on half of the CPUs instead of waiting, and going ahead when the wait is much longer than the command itself.

## D-32: Your own machines are filled in the order of the configuration

30 Dec 2026, active. With several machines of one's own, a command goes to the first that has room, not to the emptiest: so the second is only touched when it is needed, and a
person knows where to look. It is made ready for a project when the first is full for the first time. That costs one wait of a minute or two, once for each project, and
the second machine doesn't fill up with packages of projects that never need it. Where they can't be installed, no command goes: a run without
prepared packages does the very install that has just failed.

What else such a machine does counts as taken, so that heatpipe doesn't fight with a game or a build. That can go on all day, so a command waits for it for two minutes at
most, unless a machine in a cloud may be started instead. Each laptop has a queue of its own and sees the others' commands as load. Two that look at the same moment can both
think that there is room, and then the memory limit ends one of the commands. A queue on the machine itself would prevent that, and would have to be told about every laptop
that goes away.

## D-33: An extra machine only when waiting costs minutes, and none unless one asks for it

30 Dec 2026, active, supersedes D-10. An account has one machine unless `max_machines` says more. The author's principle: never start another machine if one can do the work, because
waiting a while is what everybody did on one laptop. In three weeks of real commands four or more ran at once for under 1% of the time. So a command has to have waited a minute
and be expected to wait five more, by the usual lengths of what runs. A plain threshold, as 90% load for five minutes and five commands in the queue, would never have been reached in
those weeks, and says nothing about how long the wait still is.

Which machine is the extra one isn't stored. It is any that is there while an older one of its account is, so the daemon and the check that runs without it always agree, and
nothing has to be changed when the first one goes. Commands fill the oldest first, so the extra one runs empty by itself. It isn't saved: it knows nothing that the
first doesn't. The limit counts every machine in the record, also one that is being deleted or may never have been made, because each of them could cost money. The
price: for a minute or two there may be one machine less than allowed, and for up to an hour if the cloud never said whether it made one. A connection that breaks for a moment is
no reason to start one either, though nobody can tell then how long the wait is. The three runs of D-31 that failed together all passed at DigitalOcean with
two machines allowed, after 124, 238 and 244 s: the second machine was asked for after a minute and took the third run. At Oracle this is only tested against a stand-in
for its API.

## D-34: A configuration file lists every setting there is

30 Dec 2026, active. `heatpipe init` used to write only what it had asked for, and everything else was found in the docs, if one knew to look: the author couldn't find `max_machines`
in his own file, because it had its usual value. Now each file lists all settings with their values and a short explanation, and what has no usual value is there as a
comment. All of it comes from one table, `src/laptop/settings.ts`, which the files are also read by. So a setting can't be added without its explanation. The price: the usual values are
written down in people's files, so changing one later only reaches new files. Files that are there already aren't touched, since they belong to whoever edits them.

## D-35: MIT, and the version is the git tag

30 Dec 2026, active. Anyone may use and change heatpipe. A release is an annotated tag `vX.Y.Z`, and `scripts/build.sh` puts it into the program, so there is no number in
`package.json` to forget. A build from a later commit says so, as `0.1.0-3-gabc1234`. It stays below 1.0 for now, and is not called a beta. The website has its own tags, `site-v…`.
The price: an archive downloaded without git's history can only say `dev`.

## D-36: Published on npm only

30 Dec 2026, active. No AUR and no Homebrew: npm reaches Linux and Mac alike, and Bun installs from it too, so there is one thing to release. What goes there has to be the
compiled program: run by Bun from its source, heatpipe would load the `.env` and `bunfig.toml` of whatever folder it is called in (see
`scripts/build.sh`). It is one package without anything to run at the install,
since Linux is the only system so far; a Mac needs one of its own beside it. `scripts/package.ts` puts it together, with the licences of all that is in the program, and only
for a commit that has a version tag. heatpipe refuses to work from where `npx` and `bunx` keep programs, because the check for forgotten machines would vanish with
that folder. The price: about 90 MB to download, most of it Bun, and people without npm or Bun build it themselves.

## D-37: A command is shown with its folder, and with its branch only if that tells something

30 Dec 2026, active. Five type checks in five packages looked like one command that was queued again and again. So the folder below the project's root stands before the command,
always when there is one: a row that only had it while another looked the same would change as others come and go. The whole path would mostly repeat the worktree's, so
that is only shown for an opened command. A branch would be the same on nearly every row, so it is only there while commands from several checkouts are on the page. It is the
branch and not the worktree's name, because a worktree can be on another branch than the one it was named after.

The command tells the daemon its folder and branch, and both are kept in the record on the laptop. The price: runs from before have none.

## D-38: The folder has a column of its own, after the project

30 Dec 2026, active, supersedes the place of the folder in D-37. In front of the command, folders of different lengths made every command begin somewhere else, and the list was
hard to go through. Now there is a column for them after the project, as wide as the longest folder on the page, up to a third of the command's room, and none while no command
has a folder. The rest of D-37 stays. An item keeps to one line: a second one for long commands or reasons showed fewer of them, and rows of different heights are harder to compare.
Everything in full is under Enter. The price: commands are cut a little sooner.
