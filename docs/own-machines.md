# A machine of your own

A desktop at home, or any other Linux machine that SSH reaches, can run your commands instead of a cloud, or before one. It costs nothing, and
when it is off the next account takes over.

```sh
cd ~/code/your-project
heatpipe init --host desk     # its name in ~/.ssh/config
heatpipe remove desk          # takes heatpipe off it again
```

## What it needs

- Linux on an x64 processor, and Docker with a login that may use it. Tried with Docker 29.
- That is all. heatpipe opens no port and installs nothing but one container, named `heatpipe`, with its data in the volume `heatpipe-data`.

Only `heatpipe init` in a terminal puts it there. A command that finds none says so, or goes on to the next account.

## In the configuration

```toml
[accounts.desk]
host = "desk"
owners = ["my-own-name"]
memory = 32   # GB
cpus = 12
```

Other limits count from the next command on. What isn't written stays as it is there: everything the machine has, unless somebody has set less. The
limits are the container's, so the laptop that changed them last decides for all; `heatpipe init` offers a second laptop the ones there are.

A command that takes more memory than that is ended, alone, and heatpipe says so.

## Which one a command goes to

Accounts that list the same owner are tried in the order they are written. `heatpipe init` puts your own machine before the first cloud.

| Your machine                                                           | The command                                                                                   |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| answers                                                                | runs there, also when it is busy                                                              |
| is off                                                                 | waits 2 seconds, then goes to the next account. Those after it don't wait                     |
| was there a minute ago, and is out of reach now                        | waits 10 seconds, so that a short break in the Wi-Fi doesn't start a machine that costs money |
| answers, but isn't ready: just switched on, slow, or Docker is stopped | waits up to 30 seconds, says for what, and then goes to the next account                      |
| is back                                                                | runs there again from the next command on                                                     |
| goes away while a command runs                                         | stays: the run goes on, and the command picks it up when the machine is back                  |

A project that you allowed with `heatpipe allow` goes to that one account only. `heatpipe allow desk` also does that for a project that runs
elsewhere so far. `heatpipe why -- <command>` says whose machine is up.

## What a command can reach there

The internet, and a `localhost` that all commands on that machine share. Not the machine's own services, your home network or your tailnet: a test that
connects to `localhost:5432` doesn't find your database. It sees none of the machine's disks, screens or keyboards, and runs as a user without rights.

**This guards against mistakes, not against attackers.** The container isn't privileged, but it may mount file systems and set up a network, which is
more than most may. Only list owners whose code you would run on that machine anyway.

No command runs there without that fence. After every start the container waits until heatpipe has told it the machine's addresses, and if its firewall
doesn't load, heatpipe says so and runs nothing. Of IPv6 addresses the machine's whole network is out of reach, since at home every other device has one of
those. Names are asked for at the name server that Docker gives the container, which may be your router or that machine; that is the one thing at home a
command can talk to.

## What stays there

An idle container stays, and starts again with the machine. Each project keeps its three newest bases. A project that nothing has used for 30 days
is removed, and comes back by itself when it is needed. `heatpipe down` leaves your machine alone.

Nothing limits the disk it uses, and versions of Node and the like that projects asked for stay installed. `docker system df -v` on that machine shows the
size of `heatpipe-data`. To start from nothing: `heatpipe remove desk`, then `heatpipe init --host desk`.

`heatpipe remove` deletes a container only if it has heatpipe's label and is the one in this laptop's record. If other laptops use it, it says so first.

## How it works

SSH goes to your machine by its name in your SSH configuration, and through that a second SSH goes into the container, with a host key heatpipe knows.
From there on it is a machine like one in a cloud: the same setup, the same runner, and the same check of the files before anything runs.
`src/laptop/box.ts` has all of it. Decision D-23 says why it is a container.
