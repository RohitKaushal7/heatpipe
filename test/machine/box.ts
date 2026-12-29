import path from "node:path";
import { boxName } from "../../src/laptop/box.ts";
import type { HandAccount } from "../../src/laptop/config.ts";
import { executable, tempDir } from "../fixtures.ts";
import { buildImages, docker, PLAIN, RUN } from "./images.ts";

/** Stands in for ssh: a machine called "desk" is this laptop itself, with its real Docker. "away" never answers, "blink" does while there is a
 * file that says so. Everything else, as the way into the container, goes to the real one. */
const SSH = `#!/bin/bash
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
    inspect: (format: string) => docker("inspect", "-f", format, name),
    exists: async () => (await docker("ps", "-aq", "--filter", `name=^${name}$`)) !== "",
    /** As root in the container. */
    sh: (cmd: string) => docker("exec", name, "bash", "-c", cmd),
  };
}
/** The configuration for it. */
export const onDesk = (more = "memory = 1\ncpus = 2") => `[accounts.desk]\nhost = "desk"\nowners = ["acme"]\n${more}\n`;
