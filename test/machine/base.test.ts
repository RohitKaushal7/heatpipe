import { beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { requestBase } from "../../src/laptop/base.ts";
import { connect } from "../../src/laptop/connect.ts";
import type { BaseSpec } from "../../src/shared/protocol.ts";
import { sh, tempRepo, write } from "../fixtures.ts";
import { type Machine, startMachine } from "./machine.ts";

let m: Machine;
beforeAll(async () => {
  m = await startMachine();
}, 300_000);

const SPEC: BaseSpec = {
  install:
    "mkdir -p node_modules/x packages/a/node_modules/y dist && date +%s%N > node_modules/x/stamp && echo y > packages/a/node_modules/y/f && echo d > dist/out.js && echo changed >> a.txt && echo junk > untracked.txt",
  warm: "id -un > /tmp/fixture-cache/who; pwd > /tmp/fixture-cache/where; git status --porcelain | wc -l > /tmp/fixture-cache/git; echo i > packages/a/node_modules/.cache/inside; echo h > ~/.cache/fixture/home",
  packages: ["node_modules", "*/*/node_modules"],
  kept: ["/tmp/fixture-cache", "packages/a/node_modules/.cache", "~/.cache/fixture"],
  deps: ["lock.yaml", "**/package.json"],
};
const FILES = {
  ".gitignore": "node_modules\ndist/\n*.log\n",
  "a.txt": "a\n",
  "tracked.log": "tracked, though .gitignore matches it\n",
  "lock.yaml": "1\n",
  "packages/a/package.json": "{}\n",
};

/** A project on the machine with a base; `ls` lists what is in the packed file. */
async function build(repo: string, spec: Partial<BaseSpec> = {}, o: { url?: string; key?: string } = {}) {
  const project = { key: o.key ?? `t-${crypto.randomUUID().slice(0, 8)}`, name: "app" };
  const c = await connect(m.host, project, m);
  const log: string[] = [];
  const commit = sh(repo, "git", "rev-parse", "HEAD");
  const want = { gitDir: path.join(repo, ".git"), commit, spec: { ...SPEC, ...spec }, url: o.url };
  const info = await requestBase(c, want, (l) => log.push(l)).finally(() => c.close());
  const dir = `/var/lib/heatpipe/projects/${project.key}`;
  const at = `/run/heatpipe/bases/${project.key}/${info.id}`;
  return {
    project,
    info,
    log,
    dir,
    at,
    files: async () => (await m.sh(`cd ${at} && find . -type f | sort`)).split("\n"),
  };
}

test("a base from a pack holds the main branch and its packages, and nothing else git ignores", async () => {
  const repo = await tempRepo(FILES);
  const b = await build(repo);
  expect(b.info.tree).toBe(sh(repo, "git", "rev-parse", "HEAD^{tree}"));
  expect(await b.files()).toEqual([
    "./.gitignore",
    "./a.txt",
    "./lock.yaml",
    "./node_modules/x/stamp",
    "./packages/a/node_modules/y/f",
    "./packages/a/package.json",
    "./tracked.log",
  ]);
  expect(await m.sh(`cat ${b.at}/a.txt`)).toBe("a"); // (the install changed it)
  expect(await m.sh(`stat -c %U ${b.at}/a.txt ${b.at}/node_modules/x/stamp | sort -u`)).toBe("hp");
});

test("install and warm run as hp at /w/<name>, in a repo that is clean", async () => {
  const b = await build(await tempRepo(FILES), { install: undefined });
  const kept = `${b.dir}/kept/${b.info.id}`;
  expect(await m.sh(`cat ${kept}/*/who ${kept}/*/where ${kept}/*/git`)).toBe("hp\n/w/app\n0");
});

test("kept folders are filled by the warm-up: under /tmp, inside the project and in the home", async () => {
  const b = await build(await tempRepo(FILES));
  expect(await m.sh(`cat ${b.dir}/kept/${b.info.id}/*/inside ${b.dir}/kept/${b.info.id}/*/home`)).toBe("i\nh");
  expect(await b.files()).not.toContain("./packages/a/node_modules/.cache/inside");
  expect(await m.sh("ls -A /home/hp/.cache 2>/dev/null | wc -l")).toBe("0"); // the machine's own home stays as it was
});

/** The archive GitHub would give, on the machine's own disk. */
async function archive(repo: string): Promise<string> {
  const file = `/tmp/${crypto.randomUUID()}.tgz`;
  const b64 = Bun.spawnSync(["git", "archive", "--format=tar.gz", "--prefix=repo-abc/", "HEAD"], { cwd: repo }).stdout;
  await m.sh(`echo ${b64.toString("base64")} | base64 -d > ${file}`);
  return `file://${file}`;
}

test("a base from an archive link has the exact tree, tracked files that .gitignore matches included", async () => {
  const repo = await tempRepo(FILES);
  const b = await build(repo, {}, { url: await archive(repo) });
  expect(b.info.tree).toBe(sh(repo, "git", "rev-parse", "HEAD^{tree}"));
  expect(await b.files()).toContain("./tracked.log");
  expect(b.log.join("\n")).not.toContain("your laptop");
});

test("an archive that differs is noticed, and the laptop sends the files instead", async () => {
  const repo = await tempRepo({ ...FILES, ".gitattributes": "a.txt export-ignore\n" });
  const b = await build(repo, {}, { url: await archive(repo) });
  expect(await b.files()).toContain("./a.txt");
  expect(b.log.join("\n")).toContain("sending it from your laptop");
});

test("a link that doesn't work falls back too", async () => {
  const b = await build(await tempRepo(FILES), {}, { url: "file:///nowhere.tgz" });
  expect(await b.files()).toContain("./a.txt");
});

test("a failing install says why and leaves the old base in place", async () => {
  const repo = await tempRepo(FILES);
  const b = await build(repo);
  const e = await build(repo, { install: "echo 'no such package' >&2; exit 3" }, { key: b.project.key }).catch(
    (e) => e,
  );
  expect(e.message).toContain("no such package");
  const c = await connect(m.host, b.project, m);
  expect(c.hello.base).toEqual(b.info);
  await c.close();
  expect(await m.sh(`ls ${b.dir} | grep -c building || true`)).toBe("0");
});

test("the same base isn't built twice, and only the last three are kept", async () => {
  const repo = await tempRepo(FILES);
  const first = await build(repo);
  const stamp = () => m.sh(`cat ${first.at}/node_modules/x/stamp`);
  const before = await stamp();
  expect((await build(repo, {}, { key: first.project.key })).info).toEqual(first.info);
  expect(await stamp()).toBe(before);
  for (const text of ["b", "c", "d"]) {
    await write(repo, { "a.txt": text });
    sh(repo, "git", "commit", "-qam", text);
    await build(repo, {}, { key: first.project.key });
  }
  expect(await m.sh(`ls ${first.dir}/bases/*.sqfs | wc -l; ls ${first.dir}/kept | wc -l`)).toBe("3\n3");
  expect(await m.sh(`test -e ${first.dir}/bases/${first.info.id}.sqfs; echo $?`)).toBe("1");
});

test("packages that git doesn't ignore are refused, since every run would differ", async () => {
  const e = await build(await tempRepo({ ...FILES, ".gitignore": "" })).catch((e) => e);
  expect(e.message).toContain("node_modules");
  expect(e.message).toContain("ignore");
});
