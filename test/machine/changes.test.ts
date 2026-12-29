import { beforeAll, expect, test } from "bun:test";
import { lstat, readlink } from "node:fs/promises";
import path from "node:path";
import { receiver } from "../../src/laptop/receive.ts";
import { runOn } from "../../src/laptop/run.ts";
import { takeSnapshot } from "../../src/laptop/snapshot.ts";
import type { Changes } from "../../src/shared/protocol.ts";
import { sh, tempDir, tempRepo, write } from "../fixtures.ts";
import { link, type Machine, newProject, startMachine } from "./machine.ts";

// What a command made, changed and deleted there, and what of it is on the laptop afterwards.

let m: Machine;
let stateRoot: string;
beforeAll(async () => {
  m = await startMachine();
  stateRoot = await tempDir();
}, 300_000);

const project = () =>
  tempRepo({
    ...{ ".gitignore": "coverage/\nnode_modules\n*.log\n", "a.txt": "a\n", "gone.txt": "g\n", "same.txt": "s\n" },
    ...{ "package.json": "{}\n", "sub/b.txt": "b\n" },
  });
type Extra = { withs?: string[]; out?: string[]; brings?: string[]; maxBytes?: number; also?: string[] };
async function go(dir: string, script: string, o: Extra = {}) {
  const c = await link(m, newProject());
  const began = Date.now();
  const all = [
    await takeSnapshot(dir, { stateRoot, also: o.also }),
    ...(await Promise.all((o.withs ?? []).map((w) => takeSnapshot(w, { stateRoot, plain: true })))),
  ];
  const packages = ["node_modules"];
  const back = receiver(o.out ?? [], all, began, { within: all.map((s) => s.root), packages, brings: o.brings });
  let changes: Changes | null = null;
  const spec = { packages, kept: ["cache", "/tmp/kept"], deps: [] };
  const run = runOn(
    { first: async () => c, again: () => Promise.reject(new Error("the link broke")) },
    {
      ...{ maxMs: 60_000, env: {}, out: o.out ?? [], spec, depsKey: null, argv: ["sh", "-c", script] },
      ...{ snapshot: all[0]!, withs: all.slice(1), changes: { brings: o.brings ?? [], maxBytes: o.maxBytes ?? 50e6 } },
    },
    {
      ...{ out() {}, log() {}, stdin: null, lost() {}, back() {} },
      changes(c) {
        changes = c;
      },
      file: (f) => (f.kind === "missing" ? undefined : back.put(f)),
    },
  );
  const { code } = await run.done.finally(() => c.close());
  const read = (f: string) =>
    Bun.file(path.resolve(dir, f))
      .text()
      .catch(() => null);
  return { code, changes: changes as Changes | null, notes: back.notes, read };
}

test("what was changed and made comes back, and the rest is left alone", async () => {
  const dir = await project();
  const before = (await lstat(path.join(dir, "same.txt"))).mtimeMs;
  const r = await go(
    dir,
    "echo more >> a.txt; mkdir -p new/deep; echo n > new/deep/n.sh; chmod +x new/deep/n.sh; ln -s ../a.txt new/l; touch same.txt; exit 3",
  );
  expect([r.code, r.changes]).toEqual([3, { deleted: [], left: [] }]);
  expect([await r.read("a.txt"), await r.read("new/deep/n.sh")]).toEqual(["a\nmore\n", "n\n"]);
  expect((await lstat(path.join(dir, "new/deep/n.sh"))).mode & 0o111).toBe(0o111);
  expect(await readlink(path.join(dir, "new/l"))).toBe("../a.txt");
  expect((await lstat(path.join(dir, "same.txt"))).mtimeMs).toBe(before);
  expect(sh(dir, "git", "status", "--porcelain").split("\n")).toEqual([" M a.txt", "?? new/"]);
});

test("what it deleted is named, and is still here", async () => {
  const dir = await project();
  const r = await go(dir, "rm gone.txt; rm -r sub");
  expect(r.changes?.deleted).toEqual([`${dir}/gone.txt`, `${dir}/sub/b.txt`]);
  expect(await r.read("gone.txt")).toBe("g\n");
});

test("ignored files stay there and are named, unless the project wants them back; packages and caches are neither", async () => {
  const dir = await project();
  const script =
    "mkdir -p coverage/x node_modules/y cache; echo c > coverage/x/c.json; echo l > run.log; echo m > node_modules/y/m; echo k > cache/k";
  const r = await go(dir, script);
  expect(r.changes?.left).toEqual([
    { path: `${dir}/coverage/`, why: "ignored" },
    { path: `${dir}/run.log`, why: "ignored" },
  ]);
  expect(await r.read("coverage/x/c.json")).toBeNull();
  const wanted = await go(dir, script, { brings: ["coverage/"] });
  expect(wanted.changes?.left).toEqual([{ path: `${dir}/run.log`, why: "ignored" }]);
  expect(await wanted.read("coverage/x/c.json")).toBe("c\n");
  for (const f of ["node_modules/y/m", "cache/k"]) expect(await wanted.read(f)).toBeNull();
});

test("of an ignored folder that comes back in part, the rest is named", async () => {
  const dir = await project();
  const script = "mkdir -p coverage/x; echo a > coverage/a.txt; echo b > coverage/b.txt; echo c > coverage/x/c.txt";
  const r = await go(dir, script, { out: [`${dir}/coverage/a.txt`], brings: ["coverage/x"] });
  expect([await r.read("coverage/a.txt"), await r.read("coverage/x/c.txt")]).toEqual(["a\n", "c\n"]);
  expect(r.changes?.left).toEqual([{ path: `${dir}/coverage/b.txt`, why: "ignored" }]);
});

test("what starts something by itself or looks like a secret stays there and is named, unless it is asked for", async () => {
  const dir = await project();
  const script =
    "echo '{\"x\":1}' > package.json; mkdir .husky; echo evil > .husky/pre-push; echo ok > ok.txt; echo A=1 > .env.made; echo B=2 > .env.known";
  await write(dir, { ".env.known": "B=1\n" });
  sh(dir, "git", "add", ".env.known");
  const r = await go(dir, script);
  expect(await r.read(".env.known")).toBe("B=2\n"); // (it was sent, since git knows it)
  expect(r.changes?.left).toEqual([
    { path: `${dir}/.env.made`, why: "secret" },
    { path: `${dir}/.husky/pre-push`, why: "starts something" },
    { path: `${dir}/package.json`, why: "starts something" },
  ]);
  expect([await r.read("package.json"), await r.read("ok.txt")]).toEqual(["{}\n", "ok\n"]);
  const asked = await go(dir, script, { out: [`${dir}/package.json`], brings: [".husky", ".env.made"] });
  expect(asked.changes?.left).toEqual([]);
  expect([await asked.read("package.json"), await asked.read(".husky/pre-push")]).toEqual(['{"x":1}\n', "evil\n"]);
});

test("too much of it stays there as a whole, and what was asked for by name comes all the same", async () => {
  const dir = await project();
  const r = await go(dir, "head -c 3000000 /dev/zero > big.bin; echo n > n.txt; echo film > film.mp4", {
    ...{ maxBytes: 2_000_000, out: [`${dir}/film.mp4`] },
  });
  expect(r.changes?.left).toEqual([{ path: `${dir}/big.bin`, why: "too large", bytes: 3_000_002 }]);
  expect([await r.read("n.txt"), await r.read("big.bin"), await r.read("film.mp4")]).toEqual([null, null, "film\n"]);
});

test("a folder that went along is looked at in the same way, and an ignored file that did comes back changed", async () => {
  const [dir, other] = [await project(), await tempDir({ "in.txt": "in\n", "keep.txt": "k\n" })];
  await write(dir, { "coverage/old.json": "old\n" });
  const r = await go(dir, `echo out > ${other}/out.txt; echo new > coverage/old.json; echo x > coverage/x.json`, {
    ...{ withs: [other], also: ["coverage/old.json"] },
  });
  expect(await r.read(`${other}/out.txt`)).toBe("out\n");
  expect(await r.read("coverage/old.json")).toBe("new\n");
  expect(r.changes).toEqual({ deleted: [], left: [{ path: `${dir}/coverage/x.json`, why: "ignored" }] });
});
