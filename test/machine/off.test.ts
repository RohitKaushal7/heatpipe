import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { contact } from "../../src/laptop/contact.ts";
import { installRunner } from "../../src/laptop/tunnel.ts";
import { run } from "../../src/shared/proc.ts";
import type { DropletHost } from "../cloud/fake.ts";
import { tempDir } from "../fixtures.ts";
import { dockerDroplets, droplet as start, testKey, UBUNTU } from "./droplets.ts";
import { type Machine, startMachine } from "./machine.ts";

const OFF = "sh /usr/local/lib/heatpipe/off.sh";
let host: DropletHost;
let hand: Machine;
beforeAll(async () => {
  host = await dockerDroplets();
  hand = await startMachine();
}, 600_000);
afterAll(() => host?.removeAll());

const droplet = (o: Parameters<typeof start>[1] = {}) => start(host, o);
/** Only this host key is accepted, as the daemon does it. */
async function ssh(m: { address: string; hostKey: string }, ...cmd: string[]) {
  const known = path.join(await tempDir(), "known");
  await writeFile(known, `${m.address} ${m.hostKey}\n`);
  const options = ["BatchMode=yes", "StrictHostKeyChecking=yes", `UserKnownHostsFile=${known}`, "ConnectTimeout=5"];
  const args = [
    ...options.flatMap((o) => ["-o", o]),
    "-i",
    (await testKey()).file,
    "-o",
    "IdentitiesOnly=yes",
    `root@${m.address}`,
  ];
  return run(["ssh", ...args, ...cmd], { allowFail: true });
}

test.concurrent("a machine is ours by the cloud's word: its name and its laptop's tag", async () => {
  const m = await droplet();
  expect(await m.code(`${OFF} ours`)).toBe(0);
  await m.sh(`${OFF} now`).catch(() => {}); // (the container goes from under the command)
  expect(await m.isOff()).toBe(true);
}, 60_000);

test("told to go off by a daemon that is done with it, it goes, though the connection is closed right after", async () => {
  process.env.HEATPIPE_SOCKETS = path.join(await tempDir(), "s");
  const went = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const m = await droplet();
      const here = () => ({ busy: false, closing: false, idle: 600_000, lost: 3_600_000, watcher: false });
      const c = contact(m.target, { name: m.name, here });
      await c.up();
      await c.off();
      c.stop();
      return m.isOff(8000);
    }),
  );
  expect(went).toEqual([true, true, true, true, true]);
}, 60_000);

test("a container on somebody's own machine never switches off", async () => {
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

/** At Oracle a machine that only switches itself off goes on being billed, so it has Oracle stop it. */
const AT = "HEATPIPE_OCI_API=http://169.254.169.254";
const asked = (m: { sh(cmd: string): Promise<string> }) => m.sh("cat /etc/heatpipe-test/asked 2>/dev/null || true");

test.concurrent("at Oracle it has itself stopped, and leaves the switching off to Oracle", async () => {
  const m = await droplet({ cloud: "oracle" });
  expect(await m.sh(`${OFF} ours; echo $?`)).toBe("0");
  expect(await m.sh(`${AT} ${OFF} now; echo $?`)).toBe("0");
  const id = await m.sh("curl -s -H 'Authorization: Bearer Oracle' http://169.254.169.254/opc/v2/instance/id");
  expect(await asked(m)).toBe(`POST /20160918/instances/${id}?action=STOP`);
  expect(await m.sh("ls /run | grep -c heatpipe-stop || true")).toBe("0"); // (no key is left lying there)
  expect(await m.isOff(1500)).toBe(false);
}, 60_000);

test.concurrent("if Oracle doesn't stop it, it stays on and asks again: switched off it would cost the same, and ask no more", async () => {
  for (const what of ["login", "POST"]) {
    const m = await droplet({ cloud: "oracle" });
    await m.sh(
      `echo ${what} > /etc/heatpipe-test/refuses; mkdir -p /run/heatpipe; touch -d '1 hour ago' /run/heatpipe/alive`,
    );
    expect([what, await m.sh(`${AT} ${OFF} now >/dev/null 2>&1; echo $?`)]).toEqual([what, "2"]);
    await m.sh(`${AT} ${OFF} check`);
    expect([what, await m.isOff(1500), await asked(m)]).toEqual([what, false, ""]);
    await m.sh(`echo > /etc/heatpipe-test/refuses; ${AT} ${OFF} check`);
    expect([what, await asked(m)]).toEqual([what, expect.stringContaining("action=STOP")]);
  }
}, 60_000);

test.concurrent("at Oracle too, nothing is asked for a machine that isn't ours", async () => {
  await Promise.all(
    others.map(async ([what, o]) => {
      // (the test above has machines of these names)
      const name = o.name?.replace("my-own", "my-other").replace("abcdef", "ghijkl");
      const m = await droplet({ ...o, name, cloud: "oracle" });
      expect([what, await m.code(`${OFF} ours`)]).toEqual([what, 1]);
      await m.sh(
        `mkdir -p /run/heatpipe; touch -d '1 hour ago' /run/heatpipe/alive; ${AT} ${OFF} now; ${AT} ${OFF} check; true`,
      );
      expect([what, await m.isOff(1500), await asked(m)]).toEqual([what, false, ""]);
    }),
  );
}, 90_000);

test.concurrent("commands at Oracle can't get at what the machine proves its name with", async () => {
  const m = await droplet({ cloud: "oracle" });
  await m.sh("sh /usr/local/lib/heatpipe/setup.sh");
  const get = "curl -sf -m 2 -H 'Authorization: Bearer Oracle' http://169.254.169.254/opc/v2/identity/key.pem";
  expect(await m.code(get)).toBe(0);
  expect(await m.code(`setpriv --reuid hp --regid hp --init-groups -- ${get}`)).not.toBe(0);
}, 60_000);

test.concurrent("setup.sh on a machine that isn't ours, nor a container of ours, sets no firewall", async () => {
  const m = await droplet({ name: "somebodys-server" });
  await m.sh(
    "systemctl disable -q --now heatpipe-firewall 2>/dev/null; nft flush ruleset; sh /usr/local/lib/heatpipe/setup.sh",
  );
  expect(await m.sh("nft list ruleset")).toBe("");
  expect(await m.sh("systemctl is-active heatpipe-firewall || true")).toBe("inactive");
}, 60_000);

test.concurrent("a machine that heatpipe made isn't ready without its firewall, and then runs nothing", async () => {
  const m = await droplet();
  const conf = "/etc/systemd/system/heatpipe-runner.service.d/firewall.conf";
  await m.sh(`systemctl disable -q --now heatpipe-firewall; nft flush ruleset; [ ! -e ${conf} ] || mv ${conf} /tmp/`);
  // The cloud doesn't say whose machine this is, for as long as setup waits, and then for a moment only.
  await m.sh(
    "systemctl stop heatpipe-test-cloud; mv /run/heatpipe/ours /tmp/ 2>/dev/null; ip addr del 169.254.169.254/32 dev lo",
  );
  const setUp = "HEATPIPE_MADE=yes sh /usr/local/lib/heatpipe/setup.sh";
  expect(await m.sh(`${setUp} > /tmp/said 2>&1; echo $?; tail -1 /tmp/said`)).toMatch(/^1\n.*didn't confirm/);
  await m.sh("(sleep 3; systemctl start heatpipe-test-cloud) >/dev/null 2>&1 &");
  expect(await m.code(setUp)).toBe(0);
  expect(await m.sh("systemctl is-active heatpipe-firewall")).toBe("active");
  await installRunner(m.target);
  expect(await m.sh("systemctl is-active heatpipe-runner")).toBe("active");
  await m.sh("systemctl stop heatpipe-runner heatpipe-firewall; nft flush ruleset");
  expect(await m.code("systemctl start heatpipe-runner")).not.toBe(0);
}, 90_000);

test("setup.sh in heatpipe's container on somebody's own machine: a firewall, and no switch", async () => {
  await hand.sh("sh /usr/local/lib/heatpipe/setup.sh");
  expect(await hand.sh("systemctl is-active heatpipe-off.timer heatpipe-firewall || true")).toBe("inactive\nactive");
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
