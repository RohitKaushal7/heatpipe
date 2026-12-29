import { afterEach, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { openDb } from "../src/laptop/db.ts";
import { askWatcher, watcherOff, watcherOn } from "../src/laptop/watcher.ts";
import worker, { type Env, toDelete } from "../src/watcher/worker.ts";
import { type FakeMachine, fakeCloud } from "./cloud/fake.ts";
import { movedClock, tempDir } from "./fixtures.ts";
import { wrangler } from "./wrangler.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TAG = "heatpipe-12345678";
const NOW = Date.parse("2027-01-15T12:00:00Z");
const closing: (() => void)[] = [];
const env = { ...process.env };
afterEach(() => {
  for (const k of ["HEATPIPE_STATE", "HEATPIPE_KEYCHAIN"]) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  for (const c of closing.splice(0)) c();
});

const m = (o: Partial<Parameters<typeof toDelete>[0][number]> = {}) => ({
  ...{ id: "1", name: "heatpipe-abcdef", tags: ["heatpipe", TAG], status: "active" },
  ...{ createdAt: NOW - HOUR, lastActionAt: NOW - HOUR },
  ...o,
});
const goes = (o: Parameters<typeof m>[0]) => toDelete([m(o)], TAG, NOW).length === 1;

test("deletes ours when it is off, or over 24 hours old", () => {
  expect(goes({})).toBe(false);
  expect(goes({ status: "off" })).toBe(true);
  expect(goes({ createdAt: NOW - 24 * HOUR + 1 })).toBe(false);
  expect(goes({ createdAt: NOW - 24 * HOUR })).toBe(true);
});

test("leaves one that is off and had something done to it less than 10 minutes ago, as one being saved", () => {
  expect(goes({ status: "off", lastActionAt: NOW - 9.9 * MIN })).toBe(false);
  expect(goes({ status: "off", lastActionAt: NOW - 10 * MIN })).toBe(true);
  expect(goes({ status: "off", lastActionAt: null })).toBe(false); // (couldn't be asked: the next time then)
  expect(goes({ status: "off", lastActionAt: NOW, createdAt: NOW - 25 * HOUR })).toBe(true);
});

test("leaves everything without exactly this laptop's tag, and every other name", () => {
  const old = { status: "off", createdAt: NOW - 100 * HOUR };
  for (const tags of [[], ["heatpipe"], ["heatpipe-12345679"], [`${TAG}9`], [`x${TAG}`], ["production"]])
    expect(goes({ ...old, tags })).toBe(false);
  for (const name of [
    "web-1",
    "heatpipe-abcde",
    "heatpipe-abcdefg",
    "heatpipe-ABCDEF",
    "my-heatpipe-abcdef",
    "heatpipe-abcdef-2",
  ])
    expect(goes({ ...old, name })).toBe(false);
  expect(goes(old)).toBe(true);
  for (const tag of ["", "heatpipe", "production"])
    expect(toDelete([m({ ...old, tags: ["", "heatpipe", "production"] })], tag, NOW)).toEqual([]);
});

/** The Worker against the fake cloud. */
function start(machines: Partial<FakeMachine>[] = []) {
  const clock = movedClock(NOW);
  const fake = fakeCloud({ clock });
  closing.push(() => fake.stop());
  for (const [i, o] of machines.entries())
    fake.plant({
      name: `heatpipe-aaaaa${String.fromCharCode(97 + i)}`,
      tags: ["heatpipe", TAG],
      createdAt: NOW - HOUR,
      ...o,
    });
  const env: Env = { DO_TOKEN: fake.token, KEY: "k".repeat(64), TAG, API: fake.url, LOOK_AGAIN: 20 };
  const left = () => [...fake.machines.values()].map((x) => x.name);
  return { fake, env, left, clock, tick: () => worker.scheduled({ scheduledTime: NOW }, env) };
}
const action = (ago: number, type = "snapshot") => {
  const at = new Date(NOW - ago).toISOString();
  return { type, status: "completed", started_at: at, completed_at: at };
};

test("each time it looks: what is off goes, and what is being saved, runs, or is someone else's stays", async () => {
  const s = start([
    { status: "off", actions: [action(20 * MIN)] },
    { status: "off", actions: [action(3 * MIN)] },
    { status: "off", actions: [{ ...action(30 * MIN), status: "in-progress", completed_at: null }] },
    {},
    { name: "web-1", tags: ["production"], status: "off", createdAt: 0 },
    { name: "web-2", tags: ["heatpipe"], status: "off", createdAt: 0 },
  ]);
  await s.tick();
  expect(s.left()).toEqual(["heatpipe-aaaaab", "heatpipe-aaaaac", "heatpipe-aaaaad", "web-1", "web-2"]);
  expect(s.fake.calls.filter((c) => c.startsWith("DELETE")).length).toBe(1);
});

test("one that is off, but starts to be saved a moment after the look, stays", async () => {
  const off = { status: "off" as const, actions: [action(HOUR)] };
  const s = start([off, off, off]);
  s.env.LOOK_AGAIN = 300;
  const round = s.tick();
  await Bun.sleep(150);
  const [saved, on] = [...s.fake.machines.values()];
  saved!.actions = [{ ...action(0), status: "in-progress", completed_at: null }];
  on!.status = "active";
  await round;
  expect(s.left()).toEqual([saved!.name, on!.name]); // (and the third is gone)
});

test("one that can't be deleted doesn't stop the others, and the next round tries again", async () => {
  const off = { status: "off" as const, actions: [action(HOUR)] };
  const s = start([off, off, off]);
  const [first] = [...s.fake.machines.values()];
  s.fake.next.refuse = { path: `DELETE /v2/droplets/${first!.id}`, status: 422, message: "busy" };
  await expect(s.tick()).rejects.toThrow("busy"); // (so that Cloudflare shows the round as failed)
  expect(s.left()).toEqual([first!.name]);
  s.fake.next.refuse = undefined;
  await s.tick();
  expect(s.left()).toEqual([]);
});

test("more than a page of machines", async () => {
  const s = start();
  for (let i = 0; i < 230; i++) s.fake.plant({ name: `web-${i}`, tags: [TAG], status: "off", createdAt: 0 });
  s.fake.plant({ name: "heatpipe-zzzzzz", tags: [TAG], status: "off", actions: [action(HOUR)] });
  await s.tick();
  expect(s.left().length).toBe(230);
});

test("without the key it says nothing, and with it whether its token works", async () => {
  const s = start([{}]);
  const ask = (headers: Record<string, string>) =>
    worker.fetch(new Request("https://x.workers.dev/", { headers }), s.env);
  for (const headers of [
    {},
    { "x-heatpipe-key": "" },
    { "x-heatpipe-key": "k" },
    { "x-heatpipe-key": "K".repeat(64) },
  ] as Record<string, string>[]) {
    const r = await ask(headers);
    expect([r.status, await r.text()]).toEqual([404, ""]);
  }
  const good = { "x-heatpipe-key": s.env.KEY };
  expect(await (await ask(good)).json()).toEqual({ ok: true, machines: 1 });
  s.fake.next.forbid = ["DELETE /v2/droplets"];
  expect(await (await ask(good)).json()).toMatchObject({ ok: false, message: expect.stringContaining("DELETE") });
  s.fake.next.forbid = undefined;
  s.fake.next.refuse = { path: "GET", status: 401, message: "Unable to authenticate you", id: "Unauthorized" };
  const bad = await (await ask(good)).text();
  expect(bad).toContain("Unable to authenticate you");
  expect(bad).not.toContain(s.fake.token);
  expect(s.left().length).toBe(1);
  expect(
    (await worker.fetch(new Request("https://x/", { headers: { "x-heatpipe-key": "" } }), { ...s.env, KEY: "" }))
      .status,
  ).toBe(404);
});

test("watcher on: what Cloudflare gets, with no secret in the configuration, the output, or left on disk", async () => {
  const w = await wrangler();
  const [state, said] = [await tempDir(), [] as string[]];
  process.env.HEATPIPE_STATE = state;
  process.env.HEATPIPE_KEYCHAIN = "off";
  const db = openDb(state);
  const token = "dop_v1_only_for_the_watcher";
  const url = await watcherOn({
    account: "work",
    token,
    tag: TAG,
    program: w.program,
    cloudflare: "abc",
    db,
    say: (l) => void said.push(l),
  });
  expect(url).toStartWith("https://heatpipe-watcher-12345678-work.");
  const config = JSON.parse(await w.read("wrangler.json"));
  expect(config).toMatchObject({
    name: "heatpipe-watcher-12345678-work",
    main: "worker.ts",
    triggers: { crons: ["*/30 * * * *"] },
    vars: { TAG },
    workers_dev: true,
    preview_urls: false,
  });
  const { DO_TOKEN, KEY } = JSON.parse(await w.read("given"));
  expect([DO_TOKEN, KEY.length, (await w.read("mode")).trim()]).toEqual([token, 64, "600"]);
  expect(await w.read("env")).toContain("CLOUDFLARE_ACCOUNT_ID=abc");
  for (const text of [await w.read("args"), await w.read("env"), await w.read("wrangler.json"), said.join("\n")]) {
    expect(text).not.toContain(token);
    expect(text).not.toContain(KEY);
  }
  expect(await readdir((await w.read("pwd")).trim()).catch(() => "gone")).toBe("gone");
  expect(db.watcher("work")).toMatchObject({ url, ok: true });
  // The laptop keeps the key it asks with, and not the token.
  const files = await readdir(path.join(state, "tokens"));
  expect(files).toEqual(["work-watcher-key"]);
  expect(await Bun.file(path.join(state, "tokens", files[0]!)).text()).toBe(KEY);

  // Once more without a token: the program is renewed, and what it holds stays.
  const before = await w.read("given");
  const same = await watcherOn({
    ...{ account: "work", token: null, tag: TAG, program: w.program, cloudflare: "abc", db, say: () => {} },
  });
  expect([same, await w.read("given")]).toEqual([url, before]);
  expect((await w.read("args")).trim().split("\n").at(-1)).toBe("deploy --config wrangler.json");
  expect(await Bun.file(path.join(state, "tokens", files[0]!)).text()).toBe(KEY);

  await watcherOff({ account: "work", tag: TAG, program: w.program, cloudflare: "abc", db });
  expect((await w.read("args")).trim().split("\n").at(-1)).toBe("delete --name heatpipe-watcher-12345678-work --force");
  expect([db.watcher("work"), await readdir(path.join(state, "tokens"))]).toEqual([null, []]);
});

test("asked how it is: works, broken, gone, or not to be asked at the moment", async () => {
  const state = await tempDir();
  process.env.HEATPIPE_STATE = state;
  process.env.HEATPIPE_KEYCHAIN = "off";
  const s = start([{}]);
  const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => worker.fetch(req, s.env) });
  closing.push(() => void site.stop(true));
  const url = site.url.origin;
  expect(await askWatcher(url, s.env.KEY)).toEqual({ ok: true, message: null });
  expect(await askWatcher(url, "another")).toMatchObject({ ok: false, message: expect.stringContaining("watcher on") });
  s.fake.next.forbid = ["GET /v2/droplets"];
  expect(await askWatcher(url, s.env.KEY)).toMatchObject({
    ok: false,
    message: expect.stringContaining("not authorized"),
  });
  expect(await askWatcher("http://127.0.0.1:9", s.env.KEY)).toEqual({ ok: null, message: null });
});
