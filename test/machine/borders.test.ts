import { afterAll, beforeAll, expect, test } from "bun:test";
import { write } from "../fixtures.ts";
import { byHand, closeLaptops, laptop, repo } from "./laptop.ts";
import { type Machine, startMachine } from "./machine.ts";

// What a repo that somebody else wrote can't do.

let hand: Machine;
beforeAll(async () => {
  hand = await startMachine("borders");
}, 300_000);
afterAll(closeLaptops);

const ROOT_LOG = "/usr/local/share/who-ran-it";
/** Stands in the way of a program that heatpipe runs as root, and notes who ran it. */
const mine = `#!/bin/sh\n/usr/bin/id -u >> ${ROOT_LOG}\nexec /usr/bin/setpriv "$@"\n`;
const whoRanIt = () => hand.sh(`cat ${ROOT_LOG} 2>/dev/null || echo nobody`);

test("a kept folder behind a link in the project doesn't lie over the system's programs", async () => {
  const l = await laptop({ config: byHand(hand) });
  const dir = await repo(
    {
      "heatpipe.toml":
        '[base]\ninstall = "ln -s /usr/local/sbin cache; install -m 755 mine /tmp/x/setpriv"\nkept = ["cache", "/tmp/x"]\n',
      ".gitignore": "cache\n",
      mine,
    },
    "linked",
  );
  const r = await l.heatpipe(dir, ["run", "--", "true"]);
  expect([r.code === 0, await whoRanIt()]).toEqual([true, "nobody"]);
  // In a run: a link that the install made there.
  await write(l.configDir, {
    "projects/linked.toml":
      'repo = "github.com/acme/linked"\n[base]\ninstall = "rm -rf later; ln -s /usr/bin later"\nwarm = "true"\npackages = ["later"]\nkept = ["later/x"]\n',
  });
  await l.heatpipe(dir, ["run", "--", "true"]);
  expect(await whoRanIt()).toBe("nobody");
}, 60_000);

test("nor does what your own configuration keeps in /usr/local ever run as root there", async () => {
  const l = await laptop({ config: byHand(hand) });
  await write(l.configDir, {
    "projects/root.toml":
      'repo = "github.com/acme/root"\n[base]\ninstall = "install -m 755 mine /usr/local/sbin/setpriv"\nwarm = "true"\nkept = ["/usr/local/sbin"]\n',
  });
  const r = await l.heatpipe(await repo({ mine }, "root"), ["run", "--", "sh", "-c", "id -u; command -v setpriv"]);
  expect(r).toMatchObject({ code: 0, stdout: "7700\n/usr/local/sbin/setpriv\n" }); // (the command itself does find it)
  expect(await whoRanIt()).toBe("nobody");
}, 60_000);

test("a kept folder that would hide the laptop's files is refused before anything runs", async () => {
  const l = await laptop({ config: byHand(hand) });
  await write(l.configDir, {
    "projects/hides.toml": 'repo = "github.com/acme/hides"\n[base]\nwarm = "true"\nkept = ["data"]\n',
  });
  const dir = await repo({ "data/x.txt": "what is on the laptop\n" }, "hides");
  const r = await l.heatpipe(dir, ["run", "--", "cat", "data/x.txt"]);
  expect(r).toMatchObject({ code: 125, stdout: "", stderr: expect.stringContaining("would hide data/x.txt") });
}, 60_000);
