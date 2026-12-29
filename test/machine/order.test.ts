import { afterAll, beforeAll, expect, test } from "bun:test";
import type { DropletHost } from "../cloud/fake.ts";
import { write } from "../fixtures.ts";
import { closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";
import { closeLaptops, laptop, repo } from "./laptop.ts";
import { type Machine, startMachine } from "./machine.ts";

// Accounts that list the same owner are tried one after the other.

let [a, b]: Machine[] = [];
let host: DropletHost;
beforeAll(async () => {
  a = await startMachine("order-a"); // (not at once: both build the images first)
  [b, host] = await Promise.all([startMachine("order-b"), dockerDroplets()]);
  for (const [m, name] of [
    [a, "a"],
    [b, "b"],
  ] as const)
    await m.sh(`echo ${name} > /etc/which`);
}, 300_000);
afterAll(async () => {
  await Promise.all([closeLaptops(), closeCloudy()]);
  await host?.removeAll();
});

const TIMES = { here: 200, reach: 700, blip: 6000, getIn: 12_000 };
const account = (name: string, m: Machine, o: { host?: string; ssh?: string } = {}) =>
  `[accounts.${name}]\nhost = "${o.host ?? m.host}"\nssh_config = "${o.ssh ?? m.sshConfig}"\nowners = ["acme"]\n`;
const WHICH = ["run", "--", "cat", "/etc/which"];
/** Laptops whose way to the first machine a test can take away and give back. */
async function breakable(second: string, make = (config: string) => laptop({ config, times: TIMES })) {
  const l = await make("");
  const file = `${l.configDir}/ssh`;
  const text = await Bun.file(a!.sshConfig).text();
  await write(l.configDir, { ssh: text });
  const before = await Bun.file(`${l.configDir}/config.toml`).text();
  await write(l.configDir, { "config.toml": `${account("first", a!, { ssh: file })}\n${second}\n${before}` });
  return {
    l,
    async leave() {
      await write(l.configDir, { ssh: text.replace(/HostName .*/, "HostName 192.0.2.1") });
      l.cut();
    },
    comeBack: () => write(l.configDir, { ssh: text }),
  };
}

test("the first one gets it as long as it answers", async () => {
  const [l, dir] = [await laptop({ config: account("one", b!) + account("two", a!), times: TIMES }), await repo()];
  expect(await l.heatpipe(dir, WHICH)).toMatchObject({ code: 0, stdout: "b\n", stderr: "" });
}, 60_000);

test("one that is off gives way to the next within its two seconds, and holds up only the first command", async () => {
  const config = account("one", a!, { host: "nowhere" }) + account("two", b!);
  const [l, dir] = [await laptop({ config, times: TIMES }), await repo()];
  const first = await l.heatpipe(dir, WHICH);
  expect(first).toMatchObject({ code: 0, stdout: "b\n" });
  expect(first.stderr).toContain(`nowhere doesn't answer. Using "two" instead.`);
  const start = performance.now();
  expect(await l.heatpipe(dir, WHICH)).toMatchObject({ code: 0, stdout: "b\n", stderr: "" });
  expect(performance.now() - start).toBeLessThan(TIMES.reach);
}, 60_000);

test("one that is there gets its time, however slow the way into it is", async () => {
  await a!.sh(
    `cd /usr/local/bin; mv docker docker-fast; printf '#!/bin/sh\\nsleep ${(TIMES.reach * 3) / 1000}; exec docker-fast "$@"\\n' > docker; chmod 755 docker`,
  );
  try {
    const [l, dir] = [await laptop({ config: account("one", a!) + account("two", b!), times: TIMES }), await repo()];
    expect(await l.heatpipe(dir, WHICH)).toMatchObject({ code: 0, stdout: "a\n", stderr: "" });
  } finally {
    await a!.sh("cd /usr/local/bin; mv docker-fast docker");
  }
}, 60_000);

test("one that is there but doesn't let anybody in is given up with its reason", async () => {
  await a!.sh("mv /root/.ssh/authorized_keys /root/.ssh/away");
  try {
    const [l, dir] = [await laptop({ config: account("one", a!) + account("two", b!), times: TIMES }), await repo()];
    const r = await l.heatpipe(dir, WHICH);
    expect(r).toMatchObject({ code: 0, stdout: "b\n" });
    expect(r.stderr).toMatch(/test-machine can't be reached: .*Permission denied.*[^.]\. Using "two" instead\./);
  } finally {
    await a!.sh("mv /root/.ssh/away /root/.ssh/authorized_keys");
  }
}, 60_000);

test("one that answers but has no heatpipe on it says so, and the next one gets the command at once", async () => {
  await a!.sh("mv /usr/local/bin/docker /usr/local/bin/docker-away");
  try {
    const [l, dir] = [
      await laptop({
        config: account("one", a!) + account("two", b!),
        times: { ...TIMES, reach: 30_000, getIn: 30_000 },
      }),
      await repo(),
    ];
    const r = await l.heatpipe(dir, WHICH);
    expect(r).toMatchObject({ code: 0, stdout: "b\n" });
    expect(r.stderr).toMatch(/test-machine: Docker isn't installed on that machine\. Using "two" instead\./);
  } finally {
    await a!.sh("mv /usr/local/bin/docker-away /usr/local/bin/docker");
  }
}, 60_000);

test("when all are off, the last one's reason is what the command ends with", async () => {
  const config = account("one", a!, { host: "nowhere" }) + account("two", b!, { host: "nowhere" });
  const [l, dir] = [await laptop({ config, times: TIMES }), await repo()];
  const r = await l.heatpipe(dir, WHICH);
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("nowhere can't be reached: ")]);
}, 60_000);

test("one that goes is left after a while, and one that is back gets the commands again", async () => {
  const { l, leave, comeBack } = await breakable(account("second", b!));
  const dir = await repo();
  expect((await l.heatpipe(dir, WHICH)).stdout).toBe("a\n");
  await leave();
  expect((await l.heatpipe(dir, WHICH)).stdout).toBe("b\n");
  await comeBack();
  let last = "";
  for (let i = 0; i < 30 && last !== "a\n"; i++) {
    last = (await l.heatpipe(dir, WHICH)).stdout;
    expect(["a\n", "b\n"]).toContain(last);
    if (last !== "a\n") await Bun.sleep(500);
  }
  expect(last).toBe("a\n");
}, 90_000);

test("a run that has begun stays where it is, whatever comes back or goes", async () => {
  const { l, leave, comeBack } = await breakable(account("second", b!));
  const dir = await repo();
  const r = await l.start(dir, "cat /etc/which; sleep 3; cat /etc/which");
  await r.until("a\n");
  await leave();
  await Bun.sleep(1500);
  await comeBack();
  expect(await r.end()).toMatchObject({ code: 0, stdout: "a\na\n" });
}, 60_000);

test("a network that is away for a moment doesn't start a machine that costs money", async () => {
  let s: Awaited<ReturnType<typeof cloudy>> | undefined;
  const { l, leave, comeBack } = await breakable("", async () => {
    s = await cloudy(host, { times: TIMES });
    return s.l;
  });
  const dir = await repo();
  expect((await l.heatpipe(dir, WHICH)).stdout).toBe("a\n");
  await leave();
  const waiting = l.heatpipe(dir, WHICH);
  await Bun.sleep(1500); // (twice as long as one that wasn't there a moment ago would get)
  await comeBack();
  expect(await waiting).toMatchObject({ code: 0, stdout: "a\n", stderr: "" });
  expect(s!.names()).toEqual([]);
}, 90_000);

test("a container that is only starting again keeps its commands", async () => {
  const { l } = await breakable(account("second", b!));
  const dir = await repo();
  expect((await l.heatpipe(dir, WHICH)).stdout).toBe("a\n");
  await a!.sh("touch /run/docker-stopped");
  l.cut();
  const waiting = l.heatpipe(dir, WHICH);
  await Bun.sleep(1500);
  await a!.sh("rm /run/docker-stopped");
  const r = await waiting;
  expect(r).toMatchObject({ code: 0, stdout: "a\n" });
  expect(r.stderr).not.toContain('Using "');
}, 60_000);

test("one that stays stopped is left with its reason after a while", async () => {
  const { l } = await breakable(account("second", b!), (config) =>
    laptop({ config, times: { ...TIMES, blip: 2000, getIn: 4000 } }),
  );
  const dir = await repo();
  expect((await l.heatpipe(dir, WHICH)).stdout).toBe("a\n");
  await a!.sh("touch /run/docker-stopped");
  try {
    l.cut();
    const start = performance.now();
    const r = await l.heatpipe(dir, WHICH);
    expect(r).toMatchObject({ code: 0, stdout: "b\n" });
    expect(r.stderr).toMatch(
      /is stopped\. To start it, run this on test-machine: docker start .* Using "second" instead\./,
    );
    expect(performance.now() - start).toBeLessThan(8000);
  } finally {
    await a!.sh("rm /run/docker-stopped");
  }
}, 60_000);

test("a setup that can't get in is given up, without knocking again and again", async () => {
  await a!.sh("rm -f /usr/local/lib/heatpipe/setup-version; : > /run/ways-in; touch /run/no-way-in");
  try {
    const [l, dir] = [await laptop({ config: account("one", a!) + account("two", b!), times: TIMES }), await repo()];
    const r = await l.heatpipe(dir, WHICH);
    expect(r).toMatchObject({ code: 0, stdout: "b\n" });
    expect(r.stderr).toMatch(/nobody gets in here\. Using "two" instead\./);
    await Bun.sleep(3000);
    expect(Number(await a!.sh("wc -l < /run/ways-in"))).toBeLessThan(8);
  } finally {
    await a!.sh("rm /run/no-way-in");
  }
}, 60_000);

test("a Docker that hangs holds up a command for a while, and not for ever", async () => {
  await a!.sh(`cd /usr/local/bin; mv docker docker-real; printf '#!/bin/sh\\nsleep 600\\n' > docker; chmod 755 docker`);
  const times = { ...TIMES, look: 2500 };
  try {
    const [l, dir] = [await laptop({ config: account("one", a!), times }), await repo()];
    const r = await l.heatpipe(dir, WHICH);
    expect([r.code, r.stderr]).toEqual([
      125,
      expect.stringContaining("test-machine can't be used, because it or its Docker didn't answer for 3 s"),
    ]);
    const [two, other] = [await laptop({ config: account("one", a!) + account("two", b!), times }), await repo()];
    expect((await two.heatpipe(other, WHICH)).stdout).toBe("b\n");
    // Well again, it gets its commands back.
    await a!.sh("cd /usr/local/bin; cp docker-real docker-new; mv docker-new docker; pkill -x sleep");
    let last = "";
    for (let i = 0; i < 30 && last !== "a\n"; i++, await Bun.sleep(300))
      last = (await two.heatpipe(other, WHICH)).stdout;
    expect(last).toBe("a\n");
  } finally {
    await a!.sh("cd /usr/local/bin; mv docker-real docker");
  }
}, 90_000);

test("one that has just been switched on keeps its commands: SSH is there before Docker", async () => {
  await a!.sh("touch /run/docker-starting");
  const [l, dir] = [await laptop({ config: account("one", a!) + account("two", b!), times: TIMES }), await repo()];
  const waiting = l.heatpipe(dir, WHICH);
  await Bun.sleep(5000);
  await a!.sh("rm /run/docker-starting");
  const r = await waiting;
  expect(r).toMatchObject({ code: 0, stdout: "a\n" });
  expect(r.stderr).not.toContain('Using "');
}, 60_000);

test("one that is slow gets the same time after a broken connection as before", async () => {
  await a!.sh(
    `cd /usr/local/bin; mv docker docker-fast; printf '#!/bin/sh\\nsleep 1.5; exec docker-fast "$@"\\n' > docker; chmod 755 docker`,
  );
  try {
    // (longer than it takes to get in, and far shorter than what a machine that is there gets)
    const times = { ...TIMES, blip: 2000, getIn: 25_000 };
    const [l, dir] = [await laptop({ config: account("one", a!) + account("two", b!), times }), await repo()];
    expect((await l.heatpipe(dir, WHICH)).stdout).toBe("a\n");
    l.cut();
    await Bun.sleep(200);
    expect((await l.heatpipe(dir, WHICH)).stdout).toBe("a\n");
  } finally {
    await a!.sh("cd /usr/local/bin; mv docker-fast docker");
  }
}, 90_000);

test("a container that lets heatpipe in and then hangs doesn't hold a command for ever", async () => {
  await a!.sh(
    "systemctl stop heatpipe-runner; printf '#!/bin/sh\\nsleep 600\\n' > /usr/local/bin/systemctl; chmod 755 /usr/local/bin/systemctl",
  );
  try {
    const [l, dir] = [await laptop({ config: account("one", a!), times: { ...TIMES, change: 3000 } }), await repo()];
    const r = await l.heatpipe(dir, WHICH);
    expect([r.code, r.stderr]).toEqual([
      125,
      expect.stringContaining("test-machine accepted heatpipe's connection, but then didn't answer for 3 s"),
    ]);
  } finally {
    await a!.sh("rm /usr/local/bin/systemctl; pkill -x sleep; systemctl start heatpipe-runner");
  }
}, 60_000);
