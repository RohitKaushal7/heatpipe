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
- **Kept folder**: a cache shared by runs on one machine, named in the project's config.
- **Hub**: the machine that has the cache disk and feeds the others. **Worker**: a machine without one.
- **Route**: where a machine gets something it lacks. Best first: itself, the hub, the internet, the laptop.
- **Account**: a cloud account, and the projects allowed to use it.
