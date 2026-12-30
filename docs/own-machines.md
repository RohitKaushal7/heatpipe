# Your own machine

A desktop at home, or any other Linux machine that you can reach with SSH, can run your commands instead of a cloud, or before a cloud is used. It
costs nothing, and when it is off, heatpipe uses the next account.

```sh
cd ~/code/your-project
heatpipe init --host desk     # its name in ~/.ssh/config
heatpipe remove desk          # removes heatpipe from it again
```

## Requirements

- Linux on an x64 processor.
- Docker, and a login that is allowed to use it. Tested with Docker 29.

heatpipe doesn't open any ports. All it installs is one container, named `heatpipe`, and the image it is made from. The container keeps its data in
the volume `heatpipe-data`. Your projects' tools, packages and caches are all in there: nothing is installed on the machine itself, and `heatpipe remove`
deletes the three.

Only `heatpipe init`, run in a terminal, installs that container. If a command finds that it's missing, heatpipe says so or goes on to the next
account.

## Configuration

```toml
[accounts.desk]
host = "desk"
owners = ["my-own-name"]
memory = 32   # GB
cpus = 12
```

If you change the limits, they apply from the next command on. If you leave one out, it stays as it is on the machine: no limit, unless someone has
set one. The limits belong to the container, so if several laptops use it, the last change applies to all of them. On a second laptop, `heatpipe init`
suggests the limits that are already set.

If a command uses more memory than the limit, only that command is stopped, and heatpipe tells you.

## Which machine a command goes to

If several accounts list the same owner, heatpipe tries them in the order they are written. `heatpipe init` puts your own machine before the first
cloud.

| Your machine                                                          | What happens to the command                                                                              |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| answers and has room                                                  | it runs there                                                                                            |
| answers but is full                                                   | it goes to the next account that has room, or waits ([see below](#when-your-machine-is-full))            |
| is off                                                                | it waits 2 seconds, then goes to the next account. Later commands don't wait                             |
| was reachable a minute ago but isn't now                              | it waits 10 seconds, so that a short Wi-Fi dropout doesn't start a machine that costs money              |
| answers but isn't ready: just switched on, slow, or Docker is stopped | it waits up to 30 seconds and says what for, then goes to the next account                               |
| is back                                                               | the next command runs there again                                                                        |
| can't be reached while a command is running                           | the command keeps running for up to an hour, and your terminal reconnects if the machine is back by then |

A project that you allowed with `heatpipe allow` only uses that one account. `heatpipe allow desk` also moves a project there that has been running
somewhere else. `heatpipe why -- <command>` shows which machine is up, and whether the command would have to wait.

## When your machine is full

[machines.md](machines.md#when-a-machine-is-full) explains when a command has to wait. On your own machine, heatpipe goes by the limits that you gave it, and
also by what else the machine is doing: if a game or a build takes the memory or the cores, heatpipe treats them as taken. If something else keeps the
machine busy and none of heatpipe's commands is running there, a command waits two minutes at most and then starts anyway.

If you have several machines, a command goes to the first one in your configuration that has room.

- **The first time your first machine is full**, heatpipe gets the second one ready for the project: it installs the packages and fills the caches in the
  background, inside the container. Commands go there once that is done. If it doesn't work, a waiting command says why, and heatpipe tries again after an hour.
- **A cloud account after them** gets a command right away if it has a machine up. If it doesn't, heatpipe only starts one when a command has waited for a
  minute and would have to wait five more ([`extra_after`](machines.md#more-than-one-machine)). If the cloud refuses, heatpipe asks again after ten minutes at the earliest. In the meantime, commands still go
  to your own machines as soon as there is room.
- **If several laptops share a machine**, each has a queue of its own, and sees the commands of the others as part of what is taken.

## What a command can reach

A command can reach the internet, and a `localhost` that it shares with the other commands on that machine. It can't reach the machine's own services,
your home network or your tailnet. A test that connects to `localhost:5432` won't find your database. It also can't see the machine's disks, screens
or keyboards, and it runs as an unprivileged user.

**This protects you from mistakes, not from attackers.** The container isn't privileged, but it is allowed to mount file systems and set up a network,
which is more than most containers can do. Only list owners whose code you would also run on that machine directly.

Commands never run without this protection. Each time the container starts, it waits until heatpipe has told it the machine's addresses. If its
firewall doesn't load, heatpipe says so and doesn't run anything. For IPv6, the machine's whole network is blocked, because at home every other device
has an address in it. The one thing at home that a command can talk to is the name server that Docker gives the container, which may be your router or
the machine itself.

## What stays on the machine

The container keeps running when it's idle, and starts again when the machine does. For each project it keeps the three newest bases (the installed
packages and caches). If a project hasn't been used for 30 days, it's removed, and set up again the next time you need it. `heatpipe down` doesn't
affect your own machine.

There is no limit on disk space, and tool versions that projects asked for, such as old versions of Node, stay installed. To see how much space
`heatpipe-data` uses, run `docker system df -v` on that machine. To start fresh, run `heatpipe remove desk` and then `heatpipe init --host desk`.

`heatpipe remove` only deletes a container that has heatpipe's label and is the one in this laptop's record. If other laptops use it, heatpipe tells
you first.

## How it works

heatpipe connects to your machine with SSH, by its name in your SSH configuration. Through that connection it opens a second one into the container,
which has a host key that heatpipe knows. From then on it works like a cloud machine: the same setup, the same runner, and the same check of the files
before anything runs. The code is in `src/laptop/box.ts`, and decision D-23 explains why it is a container.
