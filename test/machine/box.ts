import { mkdir } from "node:fs/promises";
import path from "node:path";
import { boxName } from "../../src/laptop/box.ts";
import type { HandAccount } from "../../src/laptop/config.ts";
import { executable, tempDir } from "../fixtures.ts";
import { buildImages, docker, PLAIN, RUN } from "./images.ts";

/** Stands in for ssh: a machine called "desk" is this laptop itself, with its real Docker. "away" never answers, "blink" does while there is a
 * file that says so. Everything else, as the way into the container, goes to the real one. */
const SSH = `#!/bin/bash
export HOME="$HP_DESK/home" # (whatever is written there on the way is found by a test)
last="\${@: -1}"; host="\${@: -2:1}"
case " $* " in *" -G "*) echo "proxycommand something"; exit ;; esac # (it can't be asked directly)
case "$host" in
  desk) PATH="$HP_DESK:$PATH" exec sh -c "$last" ;;
  blink) [ -e "$HP_DESK/blink" ] || { echo "ssh: connect to host blink port 22: No route to host" >&2; exit 255; }
    PATH="$HP_DESK:$PATH" exec sh -c "$last" ;;
  away) sleep 30; exit 255 ;;
esac
exec /usr/bin/ssh "$@"
`;

/** What makes this process, and every heatpipe with this environment, take the laptop for "desk", with a container by a name of its own. */
export async function desk(what: string) {
  await buildImages();
  const [bin, own] = [await tempDir({ ssh: SSH }), await tempDir()];
  await mkdir(path.join(own, "home"));
  await executable(path.join(bin, "ssh"));
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HP_DESK: own,
    HEATPIPE_BOX: `heatpipe-test-${RUN}-box-${what}`,
    HEATPIPE_BOX_IMAGE: PLAIN,
  };
  Object.assign(process.env, env);
  const name = boxName();
  const account: HandAccount = { name: "desk", host: "desk", owners: ["acme"], folders: [], memory: 1, cpus: 2 };
  return {
    ...{ env, name, account, bin: own },
    /** Everything on the machine that heatpipe has no business with: programs, settings, services, users, and the home of who logs in. */
    async listing(): Promise<string[]> {
      const files = `find /etc /usr/local /opt /var/lib/systemd/linger ~ -xdev \\( -name resolv.conf\\* -o -name adjtime -o -path /etc/cups \\) -prune -o -printf '%y %p %s %m\\n' 2>/dev/null`;
      const others =
        "getent passwd; getent group; systemctl list-unit-files --no-legend --no-pager | grep -v ' transient '; crontab -l 2>/dev/null";
      const said = Bun.spawnSync(["sh", "-c", `${files}; ${others}; true`], {
        env: { ...process.env, HOME: `${own}/home` },
      });
      return said.stdout.toString().split("\n").toSorted();
    },
    inspect: (format: string) => docker("inspect", "-f", format, name),
    exists: async () => (await docker("ps", "-aq", "--filter", `name=^${name}$`)) !== "",
    /** As root in the container. */
    sh: (cmd: string) => docker("exec", name, "bash", "-c", cmd),
  };
}
/** The configuration for it. */
export const onDesk = (more = "memory = 1\ncpus = 2") => `[accounts.desk]\nhost = "desk"\nowners = ["acme"]\n${more}\n`;
