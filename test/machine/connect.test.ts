import { beforeAll, expect, test } from "bun:test";
import { connect } from "../../src/laptop/connect.ts";
import { type Machine, startMachine } from "./machine.ts";

let m: Machine;
beforeAll(async () => {
  m = await startMachine();
}, 300_000);

const project = () => ({ key: `t-${crypto.randomUUID().slice(0, 8)}`, name: "app" });
const runners = () => m.sh("stat -c '%n %Y %i' /var/lib/heatpipe/runner-*.js");

test("the first connection installs the runner, the second doesn't", async () => {
  await m.sh("rm -f /var/lib/heatpipe/runner-*.js");
  await (await connect(m.host, project(), m)).close();
  const after = await runners();
  expect(after.split("\n").length).toBe(1);
  await (await connect(m.host, project(), m)).close();
  expect(await runners()).toBe(after);
});

test("a runner that arrived broken is never used under the right name", async () => {
  await m.sh("rm -f /var/lib/heatpipe/runner-*.js");
  await (await connect(m.host, project(), m)).close();
  expect(await m.sh("ls /var/lib/heatpipe | grep -c part || true")).toBe("0");
  // The name is the contents' hash, so a changed runner gets a new one and an old one is never mistaken for it.
  const [hash, file] = (await m.sh("sha256sum /var/lib/heatpipe/runner-*.js")).split(/\s+/);
  expect(file).toBe(`/var/lib/heatpipe/runner-${hash!.slice(0, 16)}.js`);
});

test("the machine speaks first, with an empty store", async () => {
  const c = await connect(m.host, project(), m);
  expect(c.hello.have).toEqual({ commits: [], shallow: [] });
  expect(c.hello.base).toBeNull();
  await c.close();
});

test("an unreachable host fails within 10 s and names the host", async () => {
  const start = Date.now();
  const e = await connect("nowhere", project(), m).catch((e) => e);
  expect(e.message).toContain("nowhere");
  expect(Date.now() - start).toBeLessThan(10_000);
}, 15_000);

test("a machine that isn't set up says what to do", async () => {
  await m.sh("mv /usr/local/bin/bun /usr/local/bin/bun-away");
  try {
    await expect(connect(m.host, project(), m)).rejects.toThrow("setup.sh");
  } finally {
    await Bun.sleep(500);
    await m.sh("mv /usr/local/bin/bun-away /usr/local/bin/bun");
  }
});

test("the runner leaves when the laptop does", async () => {
  const c = await connect(m.host, project(), m);
  expect(await m.sh("pgrep -xc bun || true")).toBe("1");
  await c.close();
  await Bun.sleep(300);
  expect(await m.sh("pgrep -xc bun || true")).toBe("0");
});
