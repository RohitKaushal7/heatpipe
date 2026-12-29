import { beforeAll, expect, test } from "bun:test";
import { mkdir, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { requestBase } from "../../src/laptop/base.ts";
import type { ProjectLink } from "../../src/laptop/link.ts";
import { type RunOn, runOn } from "../../src/laptop/run.ts";
import { takeSnapshot } from "../../src/laptop/snapshot.ts";
import type { BaseSpec } from "../../src/shared/protocol.ts";
import { sh, tempDir, tempRepo, write } from "../fixtures.ts";
import { link, type Machine, newProject, startMachine } from "./machine.ts";

let m: Machine;
let stateRoot: string;
beforeAll(async () => {
  m = await startMachine();
  stateRoot = await tempDir();
}, 300_000);

type Project = ReturnType<typeof newProject>;

type Extra = Partial<Omit<RunOn, "snapshot" | "withs">> & {
  withs?: string[];
  also?: string[];
  stdin?: string | null;
  stream?: ReadableStream<Uint8Array>;
  during?: (c: ProjectLink, signal: (n: "SIGINT" | "SIGTERM") => void) => void;
};
async function go(project: Project, dir: string, argv: string[], o: Extra = {}) {
  const c = await link(m, project);
  const got = { stdout: "", stderr: "", log: [] as string[], files: {} as Record<string, string> };
  try {
    const { withs, stdin, stream, during, also, ...rest } = o;
    const snapshot = await takeSnapshot(dir, { stateRoot, also });
    const run = runOn(
      { first: async () => c, again: () => Promise.reject(new Error("the link broke")) },
      {
        maxMs: 3_600_000,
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
          got.files[f.path] =
            f.kind === "missing" ? "(missing)" : (got.files[f.path] ?? "") + Buffer.from(f.bytes).toString();
        },
        stdin: stream ?? (stdin ? new Response(stdin).body! : null),
        lost() {},
        back() {},
      },
    );
    during?.(c, run.signal);
    const result = await run.done;
    return { ...got, ...result };
  } finally {
    c.close();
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
  const c = await link(m, project);
  const gitDir = path.join(dir, ".git");
  const info = await requestBase(c, { gitDir, commit: sh(dir, "git", "rev-parse", "main"), spec: SPEC }, () => {});
  c.close();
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

test("a copy that can't be made right never starts the command, and the difference is named", async () => {
  const dir = await tempDir({ "a.txt": "a\n" });
  await m.sh("mkdir -p /var/lib/heatpipe/empty && touch /var/lib/heatpipe/empty/stray.txt"); // so every new folder has it
  try {
    const run = go(newProject(), dir, ["sh", "-c", "echo x > /w/app/ran; echo ran"], { out: [`${dir}/ran`] });
    const e = await run.catch((e) => e);
    expect(e.message).toContain("doesn't match your laptop");
    expect(e.message).toContain("stray.txt");
  } finally {
    await m.sh("rm /var/lib/heatpipe/empty/stray.txt");
  }
});

test("a damaged base is noticed, and the run starts from nothing instead", async () => {
  const p = await projectWithBase();
  await m.sh(
    `cd /var/lib/heatpipe/projects/${p.project.key}/bases && umount /run/heatpipe/bases/${p.project.key}/${p.info.id} && ` +
      `rm -rf /tmp/x && unsquashfs -q -d /tmp/x ${p.info.id}.sqfs >/dev/null && echo damaged-longer > /tmp/x/sub/s.txt && ` +
      `mksquashfs /tmp/x ${p.info.id}.sqfs -comp lz4 -noappend -quiet -no-progress >/dev/null && rm -rf /tmp/x`,
  );
  const r = await go(p.project, p.dir, ["cat", "sub/s.txt"], { spec: SPEC, depsKey: p.info.depsKey });
  expect(r).toMatchObject({ code: 0, stdout: "s\n" });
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

test("what a run leaves in a kept folder lies beside what the warm-up packed, and can be taken away", async () => {
  const p = await projectWithBase();
  const o = { spec: SPEC, depsKey: p.info.depsKey };
  await go(p.project, p.dir, lines("echo mine > /tmp/kept/w", "rm -f /tmp/kept/nothing", "echo new > /tmp/kept/n"), o);
  expect((await go(p.project, p.dir, lines("cat /tmp/kept/w /tmp/kept/n"), o)).stdout).toBe("mine\nnew\n");
  const dir = `/var/lib/heatpipe/projects/${p.project.key}`;
  expect(await m.sh(`grep -rl mine ${dir}/kept-runs | wc -l; ls ${dir}/kept | wc -l`)).toBe("1\n0");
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
  expect(r.log).toEqual(["the project's packages have changed, so heatpipe installs them first"]); // (not the install's own chatter)
  const e = await go(p.project, p.dir, ["echo", "ran"], {
    spec: { ...SPEC, install: "echo broken; exit 4" },
    depsKey: "another",
  }).catch((e) => e);
  expect(e.message).toContain("broken");
});

test("nothing a run writes waits for the disk, and what its install left is there for the command", async () => {
  const dir = await tempRepo({ "lock.yaml": "1\n" });
  const install =
    "mkdir -p node_modules; echo i > ~/of-install; echo t > /tmp/of-install; echo v > /var/tmp/of-install";
  const r = await go(
    newProject(),
    dir,
    lines(
      "for d in . ~ /tmp /var/tmp; do findmnt -no OPTIONS -T $d | grep -c volatile; done",
      "cat ~/of-install /tmp/of-install /var/tmp/of-install",
      "stat -c %a /tmp /var/tmp",
      "cd /tmp && mkdir d && ln of-install d/hard && mv d e && rm of-install && echo more >> e/hard && ls -d /tmp/[a-z] /tmp/of*",
    ),
    { spec: { ...SPEC, install, kept: [] }, depsKey: "k", out: ["/tmp/e/hard"] },
  );
  expect(r.stdout.split("\n")).toEqual(["1", "1", "1", "1", "i", "t", "v", "1777", "1777", "/tmp/e", ""]);
  expect(r.files).toEqual({ "/tmp/e/hard": "t\nmore\n" });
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

// From here: what the first review found.

test("--out of the whole folder brings back what the command made or changed, and never .git", async () => {
  const dir = await tempRepo({ "a.txt": "a\n", "docs/b.md": "b\n", "c.txt": "123\n" });
  const r = await go(
    newProject(),
    dir,
    lines("echo changed > docs/b.md", "echo new > made", "echo 456 > c.txt", "git status >/dev/null"),
    { out: [dir] },
  );
  expect(r.files).toEqual({ [`${dir}/docs/b.md`]: "changed\n", [`${dir}/made`]: "new\n", [`${dir}/c.txt`]: "456\n" });
});

test("a folder sent along from inside the project is where the command looks for it", async () => {
  const dir = await tempRepo({ ".gitignore": "assets/\n", "a.txt": "a\n" });
  await write(dir, { "assets/logo.svg": "logo\n", "assets/more/x": "x\n" });
  const r = await go(newProject(), dir, lines("cat assets/logo.svg", `cat ${dir}/assets/more/x`), {
    withs: [`${dir}/assets`],
  });
  expect(r.stdout).toBe("logo\nx\n");
});

test("kept folders stay themselves when the list changes", async () => {
  const p = await projectWithBase();
  const spec = { ...SPEC, kept: ["/tmp/first", ...SPEC.kept] };
  const r = await go(p.project, p.dir, lines("ls /tmp/first | wc -l", "cat /tmp/kept/w"), {
    spec,
    depsKey: p.info.depsKey,
  });
  expect(r.stdout).toBe("0\nwarm\n");
});

test("a base build ends when the laptop goes away", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  const c = await link(m, newProject());
  const spec = { ...SPEC, install: "sleep 3055" };
  const building = requestBase(
    c,
    { gitDir: path.join(dir, ".git"), commit: sh(dir, "git", "rev-parse", "main"), spec },
    () => {},
  );
  building.catch(() => {});
  expect(await until("1", 3055)).toBe("1");
  c.close();
  expect(await until("0", 3055)).toBe("0");
});

test("a branch whose ignore rules no longer fit the base runs without the base", async () => {
  const p = await projectWithBase();
  await write(p.dir, { ".gitignore": "/only-this\n" }); // so the base's node_modules would show up as new files
  const r = await go(p.project, p.dir, ["cat", "a.txt"], {
    spec: { ...SPEC, install: "true" },
    depsKey: p.info.depsKey,
  });
  expect(r).toMatchObject({ code: 0, stdout: "edited\n" });
});

test("stdin the command doesn't read isn't piled up in memory", async () => {
  const dir = await tempDir();
  let read = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(q) {
      read += 1_000_000;
      if (read > 200_000_000) q.close();
      else q.enqueue(new Uint8Array(1_000_000));
    },
  });
  await go(newProject(), dir, ["sleep", "2"], { stream: endless });
  expect(read).toBeLessThan(20_000_000);
  expect((await go(newProject(), dir, ["wc", "-c"], { stdin: "x".repeat(30_000_000) })).stdout).toBe("30000000\n");
});

test("a folder git can't carry, because it is empty, is still where the command starts", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  await mkdir(path.join(dir, "empty/deep"), { recursive: true });
  expect((await go(newProject(), path.join(dir, "empty/deep"), ["pwd"])).stdout).toBe("/w/app/empty/deep\n");
});

test("a run that can't be set up is heatpipe's failure, not the command's", async () => {
  const dir = await tempDir({ "a.txt": "a\n", "deep/b.txt": "b\n" });
  await rm(path.join(dir, "deep"), { recursive: true });
  await write(dir, { deep: "a file now\n" });
  const c = await link(m, newProject());
  const snapshot = { ...(await takeSnapshot(dir, { stateRoot })), cwd: "deep" }; // as if the folder went away meanwhile
  const io = { out() {}, log() {}, file() {}, stdin: null, lost() {}, back() {} };
  const r = { snapshot, withs: [], argv: ["true"], env: {}, out: [], spec: null, depsKey: null, maxMs: 60_000 };
  const run = runOn({ first: async () => c, again: () => Promise.reject(new Error("the link broke")) }, r, io);
  await expect(run.done).rejects.toThrow("couldn't prepare");
  c.close();
});

test("the main branch keeps its name", async () => {
  const dir = await tempRepo({ "a.txt": "a\n" });
  sh(dir, "git", "branch", "-m", "master");
  sh(dir, "git", "update-ref", "refs/remotes/origin/master", "master");
  sh(dir, "git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
  const r = await go(newProject(), dir, ["git", "merge-base", "HEAD", "origin/master"]);
  expect(r.stdout.trim()).toBe(sh(dir, "git", "rev-parse", "HEAD"));
});

test("--out of the whole folder leaves the base's packages and an install's alone", async () => {
  const p = await projectWithBase();
  const make = lines(
    "echo new > made",
    "mkdir -p dist && echo built > dist/app.js",
    "echo x > node_modules/by-the-command",
  );
  const want = { [`${p.dir}/made`]: "new\n", [`${p.dir}/dist/app.js`]: "built\n" };
  expect((await go(p.project, p.dir, make, { spec: SPEC, depsKey: p.info.depsKey, out: [p.dir] })).files).toEqual(want);
  expect((await go(p.project, p.dir, make, { spec: SPEC, depsKey: "another", out: [p.dir] })).files).toEqual(want);
  // Asked for by name, they are wanted.
  const named = {
    spec: SPEC,
    depsKey: p.info.depsKey,
    out: [`${p.dir}/node_modules/installed`, `${p.dir}/node_modules/by-the-command`],
  };
  expect(Object.keys((await go(p.project, p.dir, make, named)).files).length).toBe(2);
});

test("an ignored file that was sent along is there, and git there sees what git here does", async () => {
  const dir = await tempRepo({ ".gitignore": "out/\n", "a.txt": "a\n" });
  await write(dir, { "a.txt": "edited\n", "out/clip.txt": "clip\n", "out/other.txt": "x\n", "new.txt": "n\n" });
  const r = await go(newProject(), dir, ["sh", "-c", "cat out/clip.txt; ls out; git status --porcelain"], {
    also: ["out/clip.txt"],
  });
  expect(r.stdout).toBe(`clip\nclip.txt\n${sh(dir, "git", "status", "--porcelain")}\n`);
});
