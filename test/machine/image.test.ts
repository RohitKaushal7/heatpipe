import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import type { DropletHost } from "../cloud/fake.ts";
import { sh, tempDir, write } from "../fixtures.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";

let host: DropletHost;
beforeAll(async () => {
  host = await dockerDroplets();
}, 300_000);
afterAll(async () => {
  await closeCloudy();
  await host?.removeAll();
});
const until = async (what: () => boolean | Promise<boolean>, ms = 40_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await what()) return true;
  return false;
};
/** A minute of idleness is two seconds here. */
const start = () => cloudy(host, { more: "idle_minutes = 1\n", times: { minute: 2000, here: 200, quiet: 600_000 } });
const project = (s: Cloudy, install: string) =>
  write(s.l.configDir, {
    "projects/app.toml": `repo = "github.com/acme/app"\n[base]\ninstall = '''${install}'''\nwarm = "echo from main > /tmp/kept/w"\npackages = ["node_modules"]\nkept = ["/tmp/kept"]\ndeps = ["lock.yaml"]\n`,
  });

test.concurrent("the next machine has the base and what the warm-up left, and nothing that runs left behind", async () => {
  const s = await start();
  await project(s, "mkdir -p node_modules; date +%s%N > node_modules/stamp");
  const first = await s.l.heatpipe(s.dir, [
    "run",
    "--",
    "sh",
    "-c",
    "cat node_modules/stamp; echo from a branch > /tmp/kept/w; echo x > /tmp/kept/mine; echo secret-output",
  ]);
  expect(first.code).toBe(0);
  const [one] = s.names();
  expect(
    await until(
      () =>
        s.names().length === 0 &&
        s.l
          .db()
          .images()
          .some((i) => i.state === "ready"),
    ),
  ).toBe(true);
  const second = await s.l.heatpipe(s.dir, [
    "run",
    "--",
    "sh",
    "-c",
    "cat node_modules/stamp; cat /tmp/kept/w; ls /tmp/kept",
  ]);
  const [two] = s.names();
  expect(two).not.toBe(one);
  expect(second.stdout).toBe(`${first.stdout.split("\n")[0]}\nfrom main\nw\n`);
  expect(second.stderr).not.toContain("preparing packages");
  expect(second.stderr).not.toContain("minutes");
  // (a run that is going on now has written these words itself, so only what was there before counts)
  const found = await host.sh(
    two!,
    "grep -rl 'secret-output\\|from a branch' /var/lib/heatpipe /var/log /root /tmp --exclude-dir=runs 2>/dev/null | wc -l",
  );
  expect(found).toBe("0");
  expect(await host.sh(two!, "sh /usr/local/lib/heatpipe/off.sh ours; echo $?")).toBe("0");
}, 90_000);

test.concurrent("a new base is in the image after that, and a machine that learned nothing isn't saved", async () => {
  const s = await start();
  await project(s, "mkdir -p node_modules; cat a.txt > node_modules/of");
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  expect(await until(() => s.names().length === 0 && s.l.db().images().length === 1)).toBe(true);
  const image = s.l.db().images()[0]!.name;
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  expect(await until(() => s.names().length === 0)).toBe(true);
  expect(
    s.l
      .db()
      .images()
      .map((i) => i.name),
  ).toEqual([image]);
  await write(s.dir, { "a.txt": "newer\n" });
  sh(s.dir, "git", "commit", "-qam", "newer");
  sh(s.dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  expect((await s.l.heatpipe(s.dir, ["base", "build"])).code).toBe(0);
  expect(await until(() => s.names().length === 0 && s.l.db().images().length === 2)).toBe(true);
  expect(
    await until(() =>
      s.l
        .db()
        .images()
        .every((i) => i.state === "ready"),
    ),
  ).toBe(true);
  expect((await s.l.heatpipe(s.dir, ["run", "--", "cat", "node_modules/of"])).stdout).toBe("newer\n");
}, 90_000);

test.concurrent("status names the image, and rebuild starts over", async () => {
  const s = await start();
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  expect(
    await until(
      () =>
        s.names().length === 0 &&
        s.l
          .db()
          .images()
          .some((i) => i.state === "ready"),
    ),
  ).toBe(true);
  expect((await s.l.heatpipe(s.dir, ["status"])).stdout).toContain("image");
  const r = await s.l.heatpipe(s.dir, ["image", "rebuild"]);
  expect([r.code, s.l.db().images(), [...s.fake.images.keys()]]).toEqual([0, [], []]);
}, 60_000);

test.concurrent("Ubuntu's updates run at idle priority, and the machine remembers when", async () => {
  const s = await cloudy(host, { times: { here: 200, updates: 1, quiet: 300 } });
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  const [name] = s.names();
  // Stands in for the real one, which would download for minutes.
  await host.sh(
    name!,
    `printf '#!/bin/sh\\necho "$* $(chrt -p $$ | head -1)" >> /var/log/apt-calls\\n' > /usr/local/bin/apt-get; chmod +x /usr/local/bin/apt-get; echo 2020-01-01 > /usr/local/lib/heatpipe/updated-at`,
  );
  expect(
    await until(
      async () =>
        (await host.sh(name!, "cat /usr/local/lib/heatpipe/updated-at")) === new Date().toISOString().slice(0, 10),
    ),
  ).toBe(true);
  const calls = await host.sh(name!, "cat /var/log/apt-calls");
  expect(calls).toMatch(/update .*SCHED_IDLE/);
  expect(calls).toMatch(/dist-upgrade .*SCHED_IDLE/);
}, 60_000);

test.concurrent("after an update of heatpipe the image is renewed once, so that not every machine has to be brought up to date", async () => {
  const s = await start();
  const gone = () =>
    until(
      () =>
        s.names().length === 0 &&
        s.l
          .db()
          .images()
          .every((i) => i.state === "ready"),
    );
  await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  expect(await gone()).toBe(true);
  const runner = await Bun.file(path.resolve(import.meta.dir, "../../dist/runner.js")).text();
  const newer = path.join(await tempDir({ "runner.js": `${runner}\n// (a newer one)\n` }), "runner.js");
  process.kill(s.l.daemon()!, "SIGKILL");
  const run = () => s.l.heatpipe(s.dir, ["run", "--", "true"], { env: { HEATPIPE_RUNNER: newer } });
  const log = () => Bun.file(path.join(s.l.state, "daemon.log")).text();
  expect((await run()).code).toBe(0);
  expect((await log()).split("another version").length).toBe(2);
  expect(await gone()).toBe(true);
  expect(s.l.db().images().length).toBe(2);
  expect((await run()).code).toBe(0);
  expect((await log()).split("another version").length).toBe(2); // (the third came with the right one)
  expect(await gone()).toBe(true);
  expect(s.l.db().images().length).toBe(2);
}, 100_000);
