import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { ownKey } from "../../src/laptop/make.ts";
import { fresh } from "../../src/laptop/userdata.ts";
import { run } from "../../src/shared/proc.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { tempDir } from "../fixtures.ts";
import { dockerDroplets, UBUNTU, UBUNTU_READY } from "./droplets.ts";
import { type Machine, startMachine } from "./machine.ts";

const OFF = "sh /usr/local/lib/heatpipe/off.sh";
const TAGS = ["heatpipe", "heatpipe-12345678"];
let host: DropletHost;
let hand: Machine;
let key: { file: string; public: string };
beforeAll(async () => {
  [host, key] = await Promise.all([dockerDroplets(), ownKey(await tempDir())]);
  hand = await startMachine();
}, 600_000);
afterAll(() => host?.removeAll());

let names = 0;
async function droplet(o: { name?: string; tags?: string[]; image?: string } = {}) {
  const name = o.name ?? `heatpipe-test${String.fromCharCode(97 + Math.floor(names / 26), 97 + (names++ % 26))}`;
  const { hostKey, userData } = await fresh();
  const { address } = await host.create({
    name,
    tags: o.tags ?? TAGS,
    image: o.image ?? UBUNTU_READY,
    userData,
    key: key.public,
  });
  const m = {
    name,
    address,
    hostKey,
    sh: (cmd: string) => host.sh(name, cmd),
    code: async (cmd: string) => Number(await host.sh(name, `${cmd} >/dev/null 2>&1; echo $?`)),
    isOff: async (within = 5000) => {
      for (const until = Date.now() + within; Date.now() < until; await Bun.sleep(100))
        if ((await host.status(name)) === "off") return true;
      return false;
    },
  };
  await booted(m.sh);
  return m;
}
async function booted(sh: (cmd: string) => Promise<string>) {
  for (let i = 0; ; i++) {
    const state = await sh("systemctl is-system-running; systemctl is-active heatpipe-test-cloud ssh").catch(() => "");
    if (/^(running|degraded)\nactive\nactive$/.test(state)) break;
    if (i > 100) throw new Error(`the machine didn't start: ${state}`);
    await Bun.sleep(100);
  }
}
/** Only this host key is accepted, as the daemon does it. */
async function ssh(m: { address: string; hostKey: string }, ...cmd: string[]) {
  const known = path.join(await tempDir(), "known");
  await writeFile(known, `${m.address} ${m.hostKey}\n`);
  const options = ["BatchMode=yes", "StrictHostKeyChecking=yes", `UserKnownHostsFile=${known}`, "ConnectTimeout=5"];
  const args = [...options.flatMap((o) => ["-o", o]), "-i", key.file, "-o", "IdentitiesOnly=yes", `root@${m.address}`];
  return run(["ssh", ...args, ...cmd], { allowFail: true });
}

test.concurrent("a machine is ours by the cloud's word: its name and its laptop's tag", async () => {
  const m = await droplet();
  expect(await m.code(`${OFF} ours`)).toBe(0);
  await m.sh(`${OFF} now`).catch(() => {}); // (the container goes from under the command)
  expect(await m.isOff()).toBe(true);
}, 60_000);

test("a machine made by hand never switches off", async () => {
  await hand.sh("mkdir -p /run/heatpipe && touch -d '1 hour ago' /run/heatpipe/alive");
  expect(await hand.sh(`${OFF} ours; echo $?`)).toBe("1");
  await hand.sh(`${OFF} now; ${OFF} check; true`);
  await Bun.sleep(1500);
  expect(await hand.sh("echo still here")).toBe("still here");
  await hand.sh("rm /run/heatpipe/alive");
}, 60_000);

const others: [string, { name?: string; tags?: string[] }][] = [
  ["another name", { name: "my-own-server" }],
  ["a name that only looks like ours", { name: "heatpipe-abcdef-2" }],
  ["the tag `heatpipe` alone", { tags: ["heatpipe"] }],
  ["a longer tag", { tags: ["heatpipe", "heatpipe-123456789", "x-heatpipe-12345678"] }],
  ["no tags", { tags: [] }],
];
test.concurrent("nor does one with another name or without a laptop's tag, started from our image", async () => {
  await Promise.all(
    others.map(async ([what, o]) => {
      const m = await droplet(o);
      expect([what, await m.code(`${OFF} ours`)]).toEqual([what, 1]);
      await m.sh(`mkdir -p /run/heatpipe; touch -d '1 hour ago' /run/heatpipe/alive; ${OFF} now; ${OFF} check; true`);
      expect([what, await m.isOff(1500)]).toEqual([what, false]);
    }),
  );
}, 90_000);

test.concurrent("without an answer from the cloud it stays on, and asks again", async () => {
  const m = await droplet();
  await m.sh("systemctl stop heatpipe-test-cloud; rm -f /run/heatpipe/ours; ip addr del 169.254.169.254/32 dev lo");
  expect(await m.code(`${OFF} ours`)).toBe(1);
  expect(await m.sh("ls /run/heatpipe 2>/dev/null | grep -c ours || true")).toBe("0");
  await m.sh("systemctl start heatpipe-test-cloud; sleep 0.5");
  expect(await m.code(`${OFF} ours`)).toBe(0);
}, 60_000);

test.concurrent("no runner for 15 minutes: off, also on a plain Ubuntu that was never set up", async () => {
  const m = await droplet({ image: UBUNTU });
  expect(await m.sh("ls /usr/local/bin/bun 2>&1 | grep -c 'No such'")).toBe("1");
  for (let i = 0; i < 50 && (await m.sh("systemctl is-active heatpipe-off.timer || true")) !== "active"; i++)
    await Bun.sleep(100);
  expect(await m.sh("systemctl is-active heatpipe-off.timer; systemctl is-enabled heatpipe-off.timer")).toBe(
    "active\nenabled",
  );
  await m.sh(`echo '899.9 1' > /tmp/up; ${OFF} check /tmp/up`);
  expect(await m.isOff(1500)).toBe(false);
  await m.sh(`echo '900.1 1' > /tmp/up; ${OFF} check /tmp/up`).catch(() => {});
  expect(await m.isOff()).toBe(true);
}, 60_000);

test.concurrent("a runner that reports keeps it on, and 15 minutes after its last word it goes", async () => {
  const m = await droplet();
  await m.sh(`mkdir -p /run/heatpipe; touch -d '14 minutes ago' /run/heatpipe/alive; echo '99999 1' > /tmp/up`);
  await m.sh(`${OFF} check /tmp/up`);
  expect(await m.isOff(1500)).toBe(false);
  await m.sh("touch -d '17 minutes ago' /run/heatpipe/alive; systemctl start heatpipe-off.service").catch(() => {});
  expect(await m.isOff()).toBe(true);
}, 60_000);

test.concurrent("only SSH comes in, and commands can't reach the metadata or private networks", async () => {
  const m = await droplet();
  await m.sh("sh /usr/local/lib/heatpipe/setup.sh"); // (what an image has done before it was saved)
  const as = (cmd: string) => m.code(`setpriv --reuid hp --regid hp --init-groups -- ${cmd}`);
  expect(await m.code("curl -sf -m 2 http://169.254.169.254/metadata/v1/user-data")).toBe(0); // (root can)
  expect(await as("curl -sf -m 2 http://169.254.169.254/metadata/v1/user-data")).not.toBe(0);
  const start = Date.now();
  expect(await as("curl -sf -m 5 http://10.0.0.1")).not.toBe(0);
  expect(Date.now() - start).toBeLessThan(2000); // (told at once, not left waiting)
  expect(await as("curl -sf -m 10 -o /dev/null https://registry.npmjs.org/-/ping")).toBe(0);
  expect(await as("timeout 3 bash -c 'exec 3<>/dev/tcp/127.0.0.1/22'")).toBe(0);

  await m.sh(
    "setsid -f bun -e 'Bun.serve({ port: 8080, fetch: () => new Response(\"in\") })' >/dev/null 2>&1; sleep 0.5",
  );
  expect(await m.sh("curl -s -m 2 http://127.0.0.1:8080")).toBe("in");
  expect(await fetch(`http://${m.address}:8080`, { signal: AbortSignal.timeout(1000) }).catch(() => "nothing")).toBe(
    "nothing",
  );
  expect((await ssh(m, "echo hello")).stdout.toString()).toContain("104"); // (h)
}, 90_000);

test("setup.sh on a machine made by hand sets no firewall, no switch, and leaves Ubuntu's updates alone", async () => {
  await hand.sh("sh /usr/local/lib/heatpipe/setup.sh");
  expect(await hand.sh("nft list ruleset")).toBe("");
  expect(await hand.sh("systemctl is-active heatpipe-off.timer heatpipe-firewall || true")).toBe("inactive\ninactive");
}, 60_000);

test.concurrent("a saved machine starts with its data, and with a new name and host key", async () => {
  const first = await droplet();
  await first.sh("echo kept > /var/lib/heatpipe/data; echo kept > /etc/also");
  expect((await ssh(first, "true")).code).toBe(0);
  await host.off(first.name);
  await host.save(first.name, "saved-one");
  const second = await droplet({ image: "saved-one" });
  expect(await second.sh("cat /var/lib/heatpipe/data /etc/also")).toBe("kept\nkept");
  expect((await ssh(second, "true")).code).toBe(0);
  expect((await ssh({ ...second, hostKey: first.hostKey }, "true")).code).toBe(255);
  expect(await second.code(`${OFF} ours`)).toBe(0);
}, 90_000);
