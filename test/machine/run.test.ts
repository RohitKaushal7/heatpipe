import { beforeAll, expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import path from "node:path";
import { requestBase } from "../../src/laptop/base.ts";
import { type Connection, connect } from "../../src/laptop/connect.ts";
import { type RunOn, runOn } from "../../src/laptop/run.ts";
import { takeSnapshot } from "../../src/laptop/snapshot.ts";
import type { BaseSpec } from "../../src/shared/protocol.ts";
import { sh, tempDir, tempRepo, write } from "../fixtures.ts";
import { type Machine, startMachine } from "./machine.ts";

let m: Machine;
let stateRoot: string;
beforeAll(async () => {
  m = await startMachine();
  stateRoot = await tempDir();
}, 300_000);

const newProject = () => ({ key: `t-${crypto.randomUUID().slice(0, 8)}`, name: "app" });
type Project = ReturnType<typeof newProject>;

type Extra = Partial<Omit<RunOn, "snapshot" | "withs">> & {
  withs?: string[];
  stdin?: string | null;
  during?: (c: Connection, signal: (n: "SIGINT" | "SIGTERM") => void) => void;
};
async function go(project: Project, dir: string, argv: string[], o: Extra = {}) {
  const c = await connect(m.host, project, m);
  const got = { stdout: "", stderr: "", log: [] as string[], files: {} as Record<string, string> };
  try {
    const { withs, stdin, during, ...rest } = o;
    const snapshot = await takeSnapshot(dir, { stateRoot });
    const run = runOn(
      c,
      {
        env: {},
        out: [],
        spec: null,
        depsKey: null,
        ...rest,
        argv,
        snapshot,
        withs: await Promise.all((withs ?? []).map((w) => takeSnapshot(w, { stateRoot, plain: true }))),
      },
      {
        out(stream, b) {
          got[stream === 1 ? "stdout" : "stderr"] += Buffer.from(b).toString();
        },
        log: (l) => void got.log.push(l),
        file(f) {
          got.files[f.path] = f.kind === "missing" ? "(missing)" : Buffer.from(f.bytes).toString();
        },
        stdin: stdin ? new Response(stdin).body! : null,
      },
    );
    during?.(c, run.signal);
    const result = await run.done;
    return { ...got, ...result };
  } finally {
    await c.close();
  }
}
const lines = (...cmd: string[]) => ["sh", "-c", cmd.join("\n")];

const SPEC: BaseSpec = {
  install: "mkdir -p node_modules && cp lock.yaml node_modules/installed && echo installing",
  warm: "echo warm > /tmp/kept/w",
  packages: ["node_modules"],
  kept: ["/tmp/kept"],
  deps: ["lock.yaml"],
};
/** A repo with a feature branch checked out, an uncommitted edit and a base of its main branch on the machine. */
async function projectWithBase() {
  const dir = await tempRepo({
    ".gitignore": "node_modules\n",
    "a.txt": "main\n",
    "lock.yaml": "1\n",
    "sub/s.txt": "s\n",
  });
  sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  const project = newProject();
  const c = await connect(m.host, project, m);
  const gitDir = path.join(dir, ".git");
  const info = await requestBase(c, { gitDir, commit: sh(dir, "git", "rev-parse", "main"), spec: SPEC }, () => {});
  await c.close();
  sh(dir, "git", "checkout", "-q", "-b", "feat");
  await write(dir, { "a.txt": "feat\n" });
  sh(dir, "git", "commit", "-qam", "mine");
  await write(dir, { "a.txt": "edited\n", "new.txt": "n\n" });
  return { dir, project, info, spec: SPEC };
}

test("runs the folder as edited, not the base", async () => {
  const p = await projectWithBase();
  const r = await go(p.project, p.dir, ["cat", "a.txt", "new.txt", "node_modules/installed"], {
    spec: SPEC,
    depsKey: p.info.depsKey,
  });
  expect(r).toMatchObject({ code: 0, stdout: "edited\nn\n1\n", stderr: "", log: [] });
});

test("a copy that isn't what the laptop has never starts the command", async () => {
  const p = await projectWithBase();
  // A base whose file isn't what its index says, as a damaged disk would leave it.
  await m.sh(
    `cd /var/lib/heatpipe/projects/${p.project.key}/bases && umount /run/heatpipe/bases/${p.project.key}/${p.info.id} && ` +
      `rm -rf /tmp/x && unsquashfs -q -d /tmp/x ${p.info.id}.sqfs >/dev/null && echo damaged-longer > /tmp/x/sub/s.txt && ` +
      `mksquashfs /tmp/x ${p.info.id}.sqfs -comp lz4 -noappend -quiet -no-progress >/dev/null && rm -rf /tmp/x`,
  );
  const e = await go(p.project, p.dir, ["touch", "/tmp/kept/ran"], { spec: SPEC, depsKey: p.info.depsKey }).catch(
    (e) => e,
  );
  expect(e.message).toContain("isn't what's on your laptop");
  expect(await m.sh(`ls /var/lib/heatpipe/projects/${p.project.key}/kept/*/*/`)).toBe("w"); // (a run would have left "ran")
});

test("git gives the laptop's answers", async () => {
  const p = await projectWithBase();
  const ask = [
    "git rev-parse HEAD",
    "git rev-parse --abbrev-ref HEAD",
    "git merge-base HEAD origin/main",
    "git status --porcelain",
    "git diff",
  ];
  const r = await go(p.project, p.dir, lines(...ask));
  expect(r.stdout.trimEnd()).toBe(sh(p.dir, "sh", "-c", ask.join("\n")));
});

test("the folder is at /w/<name>, and at the laptop's path too", async () => {
  const p = await projectWithBase();
  const r = await go(
    p.project,
    path.join(p.dir, "sub"),
    lines("pwd", "cat s.txt", `cat ${p.dir}/a.txt`, `echo x > ${p.dir}/made`, "cat /w/app/made"),
  );
  expect(r.stdout).toBe("/w/app/sub\ns\nedited\nx\n");
});

test("commands are an ordinary user and leave nothing behind", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const project = newProject();
  const tries = ["/etc/x", "/var/lib/heatpipe/x", "/w/x", "/root/x", "/usr/local/bin/x"].map(
    (f) => `(echo x > ${f}) 2>/dev/null && echo wrote ${f}`,
  );
  const leaves = ["/tmp/x", "/var/tmp/x", "/dev/shm/x", "~/x", "~/.cache/x", "./x"].map(
    (f) => `mkdir -p $(dirname ${f}); echo x > ${f} && echo ok`,
  );
  const r = await go(project, dir, lines("id -un", ...tries, ...leaves));
  expect(r.stdout).toBe(`hp\n${"ok\n".repeat(6)}`);
  const again = await go(
    project,
    dir,
    lines("ls -d /tmp/x /var/tmp/x /dev/shm/x ~/x ~/.cache/x ./x 2>/dev/null | wc -l"),
  );
  expect(again.stdout).toBe("0\n");
});

test("two runs at once don't see each other", async () => {
  const p = await projectWithBase();
  const cmd = (n: string) => lines(`echo ${n} > a.txt`, `echo ${n} > /tmp/f`, "sleep 0.5", "cat a.txt /tmp/f");
  const [one, two] = await Promise.all([go(p.project, p.dir, cmd("one")), go(p.project, p.dir, cmd("two"))]);
  expect([one.stdout, two.stdout]).toEqual(["one\none\n", "two\ntwo\n"]);
});

test("a kept folder's files are there for the next run", async () => {
  const p = await projectWithBase();
  expect(
    (
      await go(p.project, p.dir, lines("cat /tmp/kept/w", "echo more > /tmp/kept/m"), {
        spec: SPEC,
        depsKey: p.info.depsKey,
      })
    ).stdout,
  ).toBe("warm\n");
  expect((await go(p.project, p.dir, ["cat", "/tmp/kept/m"], { spec: SPEC, depsKey: p.info.depsKey })).stdout).toBe(
    "more\n",
  );
});

test("stdout and stderr stay apart, bytes and all, and the exit code is the command's", async () => {
  const dir = await tempDir();
  const r = await go(
    newProject(),
    dir,
    lines("echo a", "echo b >&2", "head -c 3000000 /dev/zero | tr '\\0' x", "exit 7"),
  );
  expect([r.code, r.stdout.length, r.stderr]).toEqual([7, 3_000_002, "b\n"]);
  expect((await go(newProject(), dir, ["no-such-command"])).code).toBe(127);
});

test("piped stdin arrives, and with none a command that reads ends at once", async () => {
  const dir = await tempDir();
  const text = "line\n".repeat(50_000);
  expect((await go(newProject(), dir, ["cat"], { stdin: text })).stdout).toBe(text);
  const start = Date.now();
  expect((await go(newProject(), dir, ["cat"])).stdout).toBe("");
  expect(Date.now() - start).toBeLessThan(3000);
});

const sleepers = (n: number) => m.sh(`pgrep -fxc 'sleep ${n}' || true`);
const until = async (want: string, n: number) => {
  for (let i = 0; i < 50 && (await sleepers(n)) !== want; i++) await Bun.sleep(100);
  return sleepers(n);
};

test("Ctrl-C stops the command and its children", async () => {
  const dir = await tempDir();
  const r = await go(newProject(), dir, lines("trap 'echo stopping' INT", "sleep 3011 & sleep 3011", "exit 130"), {
    during: (_, signal) => void until("2", 3011).then(() => signal("SIGINT")),
  });
  expect(r.code).toBe(130);
  expect(r.stdout).toBe("stopping\n");
  expect(await until("0", 3011)).toBe("0");
});

test("the laptop going away stops the command, and the machine is tidy", async () => {
  const dir = await tempDir();
  const project = newProject();
  await go(project, dir, ["sleep", "3022"], { during: (c) => void until("1", 3022).then(() => c.close()) }).catch(
    () => {},
  );
  expect(await until("0", 3022)).toBe("0");
  for (let i = 0; i < 30 && (await m.sh("pgrep -xc bun || true")) !== "0"; i++) await Bun.sleep(100);
  expect(await m.sh("grep -c /var/lib/heatpipe/runs /proc/mounts || true; ls /var/lib/heatpipe/runs | wc -l")).toBe(
    "0\n0",
  );
});

test("what a killed runner left is cleaned up by the next one", async () => {
  const dir = await tempDir();
  const project = newProject();
  await go(project, dir, ["sleep", "3033"], {
    during: () => void until("1", 3033).then(() => m.sh("pkill -9 -x bun")),
  }).catch(() => {});
  expect(await until("0", 3033)).toBe("0");
  await go(project, dir, ["true"]);
  await Bun.sleep(500);
  expect(await m.sh("ls /var/lib/heatpipe/runs | wc -l")).toBe("0");
});

test("other folders appear at their own path", async () => {
  const p = await projectWithBase();
  const other = await tempDir({ "render.mjs": "console.log('rendered')\n", "lib/x.txt": "lib\n" });
  const r = await go(p.project, p.dir, lines(`cat ${other}/lib/x.txt`, `bun ${other}/render.mjs`, "cat a.txt"), {
    withs: [other],
  });
  expect(r.stdout).toBe("lib\nrendered\nedited\n");
});

test("changed packages are installed first, for this run only", async () => {
  const p = await projectWithBase();
  await write(p.dir, { "lock.yaml": "2\n" });
  const r = await go(p.project, p.dir, ["cat", "node_modules/installed"], { spec: SPEC, depsKey: "another" });
  expect(r.stdout).toBe("2\n");
  expect(r.log).toEqual(["the packages differ from the base's, so they are installed first"]); // (not the install's own chatter)
  const e = await go(p.project, p.dir, ["echo", "ran"], {
    spec: { ...SPEC, install: "echo broken; exit 4" },
    depsKey: "another",
  }).catch((e) => e);
  expect(e.message).toContain("broken");
});

test("a plain folder runs with no base and isn't a git repo there either", async () => {
  const dir = await tempDir({ "in.txt": "in\n" });
  await symlink("in.txt", path.join(dir, "link"));
  const r = await go(newProject(), dir, lines("cat link", "git rev-parse 2>/dev/null || echo no repo"));
  expect(r.stdout).toBe("in\nno repo\n");
});

test("results come back: files, folders, links, from the folder, another folder and /tmp", async () => {
  const dir = await tempDir({ "a.txt": "a\n" });
  const other = await tempDir({ "b.txt": "b\n" });
  const make = lines(
    "mkdir -p out/deep",
    "echo 1 > out/one",
    "echo 2 > out/deep/two",
    "ln -s one out/link",
    `echo 3 > ${other}/three`,
    "echo 4 > /tmp/four",
    "exit 5",
  );
  const r = await go(newProject(), dir, make, {
    withs: [other],
    out: [`${dir}/out`, `${other}/three`, "/tmp/four", `${dir}/nothing`],
  });
  expect(r.code).toBe(5);
  expect(r.files).toEqual({
    [`${dir}/out/one`]: "1\n",
    [`${dir}/out/deep/two`]: "2\n",
    [`${dir}/out/link`]: "one",
    [`${other}/three`]: "3\n",
    "/tmp/four": "4\n",
    [`${dir}/nothing`]: "(missing)",
  });
});

test("a run gets the CPUs it asked for", async () => {
  const dir = await tempDir();
  expect((await go(newProject(), dir, ["nproc"], { cpus: 2 })).stdout).toBe("2\n");
});

test("environment: only what was asked for", async () => {
  const dir = await tempDir();
  const r = await go(newProject(), dir, ["env"], { env: { ASKED: "yes 1\n2" } });
  expect(r.stdout).toContain("ASKED=yes 1\n2\n");
  expect(r.stdout).toContain("HOME=/home/hp\n");
  expect(r.stdout).not.toContain("HP_");
  expect(r.stdout).not.toContain("SSH_");
});
