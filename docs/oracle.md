# Oracle Cloud

heatpipe can create its machines at Oracle Cloud instead of DigitalOcean. It works the same way and costs about 40% less: 16 CPUs and 32 GB are $0.30
an hour. The first part of [machines.md](machines.md) applies to both. This page is about what is different.

Last tested on a real account on 29 December 2026, in Mumbai.

## Setup

```sh
cd ~/code/your-project
heatpipe init     # and choose Oracle Cloud
```

You need an Oracle Cloud account. The free trial works.

Oracle has no page that creates a token for a program. Instead, `heatpipe init` creates a key on your laptop and puts a script on your clipboard. You paste
it into Cloud Shell, Oracle's terminal in the browser (press `o` to open it, or `s` to read the script first). When it's done, you copy its last six lines
back to heatpipe. The private half of the key stays on your laptop, in the system keychain.

The script creates:

- a compartment named `heatpipe`. Everything that heatpipe creates is in it.
- a user named `heatpipe`, which has no password. Its key can manage machines and disks in that compartment. Outside it, the key can only look up how
  many machines the account may have and whether Oracle has room for more.
- a rule that lets a machine in that compartment stop itself, and nothing else.
- a network with one public subnet, in the region that the console shows. A trial account has only one region.

It creates no machine and costs nothing. If something with one of these names exists already and heatpipe didn't create it, the script leaves it alone and
stops. You can paste it again if it stops halfway. A new key can take a few minutes until all of Oracle's servers accept
it, and `heatpipe init` waits for that.

## Configuration

```toml
[accounts.me]
cloud = "oracle"
owners = ["my-own-name"]
region = "ap-mumbai-1"
size = "e5-16-32"   # 16 CPUs, 32 GB
disk = 50           # GB
```

Oracle doesn't have a list of sizes. You can choose any even number of CPUs and any amount of memory, for example `e5-12-64`. `e5`, `e6` and `e4` are
three generations of AMD processors. If Oracle has no room for the one you chose, heatpipe uses another one with the same numbers.

`heatpipe init` offers the sizes that your account may have. A trial account usually allows one machine at a time. We recommend one
machine for other accounts too. [More than one](machines.md#more-than-one-machine) should work here, but we have only tested it against a simulated Oracle, not with a
real account. An extra machine starts from the spare copy of the saved disk, and its own disk is deleted together with it.

A larger disk is faster. In our tests, a 47 GB disk read 50 MB per second and a 200 GB disk 108 MB per second. If you make `disk` larger, that applies from
the machine after the next one. If you make it smaller, the next machine is set up from scratch.

## What is different

- **Oracle can run out of machines.** heatpipe then says so, and the command doesn't run. Try again later, or in the next account.
- **Oracle limits how often an account can start machines**, to about once a minute for everything in the account. heatpipe waits for up to a minute and a
  half.
- **heatpipe keeps a disk instead of an image.** A machine that starts from a saved image at Oracle has to wait for its disk to fill first, which made it twice as slow
  in our tests. So heatpipe keeps a copy of the disk. The next machine starts from that copy, and Oracle makes another one at the same time.
- **You don't need the watcher.** If your laptop goes to sleep, the machine stops itself ten minutes after its last use. If a command is running or its
  result hasn't been fetched, the machine continues for up to an hour first, and that result is lost if you aren't back by then. A stopped machine costs only
  its disk, and heatpipe deletes it when your laptop is back. Only a machine that hangs completely stays on until then.

## Timings

Measured on 29 December 2026 in Mumbai, with 16 CPUs, from asking for a machine until heatpipe could use it:

|                                                           |       |
| --------------------------------------------------------- | ----- |
| The first machine, from plain Ubuntu, including its setup | 100 s |
| A machine from the kept disk                              | 39 s  |
| Saving a machine: stopping it and copying its disk        | 19 s  |

## What it costs

The kept disk costs $0.06 per GB per month, so $3 for 50 GB. The first 200 GB in an account are free, and heatpipe uses at most twice the size of your disk.
Other disks in the account count towards those 200 GB too.

If you delete a machine on Oracle's website, let it delete the boot volume too. A disk that is left behind keeps costing money. `heatpipe status` shows such
disks, and `heatpipe down` followed by the name deletes one.

Oracle bills machines by the second. `heatpipe status` calculates with Oracle's list prices of December 2026, because Oracle doesn't tell a program what
the account pays.

## Remove it

1. Run `heatpipe down`, and remove the account from `~/.config/heatpipe/config.toml`.
2. In Oracle's console, delete the user `heatpipe`. Its key stops working right away.
3. In the compartment `heatpipe`, delete the boot volumes (under Block Storage) and the network `heatpipe` with everything in it (under Networking). Then you
   can delete the compartment.
4. Also delete the group `heatpipe`, the dynamic group `heatpipe-machines`, and the policies `heatpipe` and `heatpipe-stop`.
