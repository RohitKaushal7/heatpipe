# Words used here

- **Laptop**: the machine heatpipe is typed on. **Machine**: a remote Linux computer that runs commands.
- **Machine of one's own**: one that heatpipe didn't make, as a desktop at home. heatpipe uses it through its **container** there: one for each
  machine, made by `heatpipe init`, with limits.
- **Away**: a machine of one's own that doesn't answer. Its commands go to the next account.
- **Others**: what somebody's own machine does besides heatpipe. It counts as taken.
- **Run**: one command sent to a machine, with the folder it needs.
- **Snapshot**: the exact contents of a folder at one moment: tracked files as they are on disk, plus new files git doesn't
  ignore.
- **Fingerprint**: a snapshot's git tree hash. Two folders with the same fingerprint have the same files.
- **Pack**: the git objects a machine lacks for a snapshot.
- **Base**: one read-only file with a project's main branch, its installed packages and its warmed caches.
- **Layer**: a run's own thin writable folder over the base. Thrown away after the run.
- **Store**: a project's git objects on a machine, added to by every pack.
- **Kept folder**: a cache outside the project that the warm-up fills, named in the project's config. A run writes to a layer
  over it.
- **Image**: a machine saved whole in the cloud, with its setup, tools, stores and bases. The next machine starts from it. At Oracle it is a disk that is
  kept, and a copy of it is made for the next machine whenever one starts.
- **Runner**: heatpipe's service on a machine. It starts runs, keeps their output, and knows whether the machine is in use.
- **Daemon**: heatpipe's process on the laptop, one per user, there while there is a machine. It makes, reaches and deletes
  machines.
- **Check**: a timer on the laptop that deletes what the daemon should have deleted, and shares nothing with it but the rules
  and the record.
- **Watcher**: an optional program on the developer's own Cloudflare that deletes what a laptop that stays away has left.
- **Record**: the laptop's database of every machine and image it made. What isn't in it is never deleted by the laptop.
- **In use**: a run is going, a result hasn't been fetched, a folder is kept, or a base is being built. A machine in use
  stays.
- **Source**: where a machine gets something it lacks. Best first: itself, its image, the internet, the laptop.
- **Rule**: a command that a project calls heavy, as one would type it.
- **Stand-in**: a small program that comes before the real one of its name in `PATH`. A command with a rule is **caught** by it and
  **routed**: heatpipe decides whether it runs on a machine or **here**, on the laptop.
- **Hook**: what a shell or an agent reads so that the stand-ins come first.
- **Patience**: for how long a caught command waits for a machine that is ready.
- **Room**: the memory and the cores that a machine has left for another command. A machine without is **full**.
- **Extra machine**: one that was started because the others of its account were full. The oldest one is the **first**, and all others are extra.
- **Queue**: the commands that wait for room, in the order in which they first asked.
- **Needs**: the memory and the cores that a command is expected to take, by its last runs.
- **Load**: how busy a machine is, or what one run uses of it: cores and memory, measured on the machine once a second.
- **Cold start**: the time from asking the cloud for a machine until its runner answers.
- **Pause**: from when nothing runs any more until a command asks for a machine again.
- **Replay**: going through the record again with another value of a setting, to see what it would have come to.
- **Suggestion**: a value that comes to less in the replay, with how sure that is. heatpipe never acts on it.
- **Account**: a cloud account or a machine of one's own, and the projects allowed to use it.
