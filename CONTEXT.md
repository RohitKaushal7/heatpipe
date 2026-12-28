# Words used here

- **Laptop**: the machine heatpipe is typed on. **Machine**: a remote Linux computer that runs commands.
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
- **Image**: a machine saved whole in the cloud, with its setup, tools, stores and bases. The next machine starts from it.
- **Runner**: heatpipe's service on a machine. It starts runs, keeps their output, and knows whether the machine is in use.
- **Daemon**: heatpipe's process on the laptop, one per user, there while there is a machine. It makes, reaches and deletes
  machines.
- **Check**: a timer on the laptop that deletes what the daemon should have deleted, and shares nothing with it but the rules
  and the record.
- **Watcher**: an optional program on the developer's own Cloudflare that deletes what a laptop that stays away has left.
- **Record**: the laptop's database of every machine and image it made. What isn't in it is never deleted by the laptop.
- **In use**: a run is going, a result hasn't been fetched, a folder is kept, or a base is being built. A machine in use
  stays.
- **Route**: where a machine gets something it lacks. Best first: itself, its image, the internet, the laptop.
- **Account**: a cloud account or a machine of one's own, and the projects allowed to use it.
