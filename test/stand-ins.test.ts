import { beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { openDb } from "../src/laptop/db.ts";
import { isOff, refresh, turn } from "../src/laptop/stand-ins.ts";
import { executable, tempDir, write } from "./fixtures.ts";

// The stand-ins with real shells. Behind them are programs that say how they were called, and in place of heatpipe one that says
// what it was given.

const TELL = `#!/bin/sh
printf '%s' "$(basename "$0")"; for a in "$@"; do printf ' [%s]' "$a"; done; echo
case ":$PATH:" in *stand-ins*) echo "the folder is still in PATH";; esac
exit \${EXIT:-0}
`;
type Place = Awaited<ReturnType<typeof place>>;
async function place(rules = ["pnpm test", "tsc", "node --test", "ffmpeg", "./it's odd.sh"]) {
  const [config, state, share, real, dir] = await Promise.all([tempDir(), tempDir(), tempDir(), tempDir(), tempDir()]);
  for (const name of ["pnpm", "tsc", "node", "ffmpeg", "npx", "mise"]) {
    await writeFile(path.join(real, name), TELL);
    await executable(path.join(real, name));
  }
  const heatpipe = path.join(real, "heatpipe");
  await writeFile(
    heatpipe,
    `#!/bin/sh\nshift; printf CAUGHT; for a in "$@"; do printf ' [%s]' "$a"; done; echo\nexit 7\n`,
  );
  await executable(heatpipe);
  await write(config, {
    "projects/app.toml": `repo = "github.com/acme/app"\n[route]\ncommands = ${JSON.stringify(rules)}\n`,
  });
  const env = {
    ...{ HOME: process.env.HOME!, PATH: `${real}:/usr/bin:/bin`, LANG: "C.UTF-8" },
    ...{ HEATPIPE_CONFIG: config, HEATPIPE_STATE: state, HEATPIPE_SHARE: share },
  };
  const as = { configDir: config, share, state, program: [heatpipe], path: env.PATH };
  await refresh(as, { force: true });
  const run = (script: string, o: { shell?: string[]; env?: Record<string, string> } = {}) => {
    const r = Bun.spawnSync([...(o.shell ?? ["bash", "-c"]), `. '${share}/hook.sh'\n${script}`], {
      ...{ cwd: dir, env: { ...env, ...o.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    });
    return { code: r.exitCode, out: r.stdout.toString().trimEnd(), err: r.stderr.toString().trimEnd() };
  };
  return { ...as, as, config, real, dir, env, heatpipe, run };
}
let p: Place;
beforeAll(async () => {
  p = await place();
});

for (const [script, want] of [
  ["pnpm test a.ts", "CAUGHT [pnpm] [test] [a.ts]"],
  ["pnpm --filter x test", "CAUGHT [pnpm] [--filter] [x] [test]"],
  ["mise exec -- pnpm test", "CAUGHT [mise] [exec] [--] [pnpm] [test]"],
  ["npx tsc -p .", "CAUGHT [npx] [tsc] [-p] [.]"],
  ["tsc", "CAUGHT [tsc]"],
  ["ffmpeg -i a b", "CAUGHT [ffmpeg] [-i] [a] [b]"],
  ["pnpm test | cat", "CAUGHT [pnpm] [test]"],
  ["for i in 1; do pnpm test $i; done", "CAUGHT [pnpm] [test] [1]"],
  ["timeout 5 nice pnpm test", "CAUGHT [pnpm] [test]"],
  ["cd /tmp && FOO=1 pnpm test", "CAUGHT [pnpm] [test]"],
  ["bash -c 'pnpm test'", "CAUGHT [pnpm] [test]"],
  ["pnpm install", "pnpm [install]"],
  ["pnpm", "pnpm"],
  ["node server.js", "node [server.js]"],
  ["HEATPIPE=off pnpm test", "pnpm [test]"],
  ["HEATPIPE=off tsc -p .", "tsc [-p] [.]"],
] as const)
  test(`in a shell: ${script}`, () => expect(p.run(script).out).toBe(want));

test("what is caught and what isn't both give the program's own exit code", () => {
  expect(p.run("pnpm test").code).toBe(7);
  expect(p.run("EXIT=3 pnpm install").code).toBe(3);
});

test("every argument arrives as it was", () => {
  const odd = `'a b' "it's" '"q"' '' $'two\\nlines' '*' '--' -- 'ü' '\\\\'`;
  const want = `[a b] [it's] ["q"] [] [two\nlines] [*] [--] [--] [ü] [\\\\]`;
  expect(p.run(`pnpm test ${odd}`).out).toBe(`CAUGHT [pnpm] [test] ${want}`);
  expect(p.run(`pnpm add ${odd}`).out).toBe(`pnpm [add] ${want}`);
});

test("in a script file, and in a function", async () => {
  await write(p.dir, { "check.sh": "#!/bin/sh\npnpm test from-a-script\n" });
  expect(p.run("sh check.sh").out).toBe("CAUGHT [pnpm] [test] [from-a-script]");
  expect(p.run('f() { pnpm test "$@"; }; f x').out).toBe("CAUGHT [pnpm] [test] [x]");
});

test("a program that isn't there: 127, as without heatpipe", async () => {
  const q = await place();
  await rm(path.join(q.real, "ffmpeg"));
  const r = q.run("ffmpeg x", { env: { HEATPIPE: "off", PATH: q.real }, shell: ["/bin/bash", "-c"] });
  expect([r.code, r.err]).toEqual([127, expect.stringContaining("not found")]);
});

test("heatpipe gone, moved or not allowed to run: the real program", async () => {
  const q = await place();
  await chmod(q.heatpipe, 0o644);
  expect(q.run("pnpm test").out).toBe("pnpm [test]");
  await rm(q.heatpipe);
  expect(q.run("pnpm test").out).toBe("pnpm [test]");
  await rm(path.join(q.share, "stand-ins"), { recursive: true });
  expect(q.run("pnpm test").out).toStartWith("pnpm [test]\n");
});

test("switched off for the whole laptop and on again, also for a shell that is open, and it is noted when", async () => {
  const q = await place();
  await turn(false, q.as);
  expect([q.run("pnpm test").out, await isOff(q.share)]).toEqual(["pnpm [test]", true]);
  await turn(false, q.as);
  await turn(true, q.as);
  expect([q.run("pnpm test").out, await isOff(q.share)]).toEqual(["CAUGHT [pnpm] [test]", false]);
  expect(
    openDb(q.state)
      .routing()
      .map((r) => r.isOn),
  ).toEqual([false, true]); // (a word for each change, not for each call)
});

test("the hook notes the variables there are, never a long value, and is the same when read twice", () => {
  const secret = "s3cr3t-value";
  const r = p.run(`. '${p.share}/hook.sh'; . '${p.share}/hook.sh'; echo "$HEATPIPE_KNOWN"; echo "$PATH"`, {
    env: { TOKEN: secret, CI: "1", ODD: "a b", EMPTY: "", UE: "übergrößenträger" },
  });
  const [known, PATH] = r.out.split("\n");
  for (const word of [` TOKEN:${secret.length} `, " CI=1 ", " ODD=a_b ", " EMPTY= ", " UE:16 "])
    expect(known).toContain(word);
  expect(known).not.toContain(secret);
  expect(PATH!.split(":").filter((d) => d.endsWith("stand-ins")).length).toBe(1);
  expect(p.run("compgen -v; compgen -A function").out).not.toMatch(/^(name|value|heatpipe_note)$/m);
});

/** Says which variables count as set for a command. */
const ASK = `'${process.execPath}' '${path.resolve(import.meta.dir, "ask-variables.ts")}'`;

test("which variables were set for a command, as real shells hand them on", async () => {
  const env = { CI: "1", LONG: "something longer", UE: "ü", WORD: "übe" };
  for (const [script, want] of [
    [ASK, ""],
    [`FOO=1 ${ASK}`, "FOO"],
    [`export FOO=1; ${ASK}`, "FOO"],
    [`FOO=1 timeout 5 ${ASK}`, "FOO"],
    [`FOO=1 bash -c "${ASK}"`, "FOO"],
    [`S=1; ${ASK}`, ""],
    [`LONG=else ${ASK}`, "LONG"],
    [`env -u LONG ${ASK}`, "LONG"],
    [`f() { :; }; export -f f; ${ASK}`, ""],
  ] as const) {
    expect([script, p.run(script, { env }).out]).toEqual([script, want]);
    // Lengths are counted in other ways where no language is set.
    expect([script, p.run(script, { env: { ...env, LANG: "C", LC_ALL: "C" } }).out]).toEqual([script, want]);
  }
});

test("lists, names without a value and odd settings in a shell's start-up file don't count", async () => {
  // mise does the first by itself, in every shell where it is active.
  for (const before of [
    "export -a list=(a b)",
    "export NOTHING",
    "declare -Ax map=([a]=b)",
    "IFS=:",
    "set -u",
    "set -e",
    "set -a",
    "export name=a value=b all=c stat=d at=e rest=f",
  ]) {
    const r = p.run(`${before}; unset heatpipe_read HEATPIPE_KNOWN; . '${p.share}/hook.sh'; ${ASK}`);
    expect([before, r.out, r.err]).toEqual([before, "", ""]);
  }
});

test("a variable stays one that was set, also when the hook is read again further in", async () => {
  const hook = `. '${p.share}/hook.sh'`;
  const inner = `${hook}; ${ASK}`;
  for (const [script, want] of [
    [`export FOO=1; ${inner}`, "FOO"], // (as with `source ~/.bashrc`)
    [`FOO=1 bash -c "${inner}"; :`, "FOO"], // (as an agent does that was started like this)
    [`FOO=1 timeout 9 setsid -w bash -c "${inner}"; :`, "FOO"],
    [`FOO=1 bash --norc -ic "${inner}" 2>/dev/null; :`, "FOO"],
  ] as const)
    expect([script, p.run(script).out]).toEqual([script, want]);
  // The shell that noted them is no more: all of these came from somewhere else, as in a desktop that a login shell started.
  expect(p.run(`FOO=1 exec timeout 9 bash -c "${inner}"`).out).toBe("");
});

test("a new terminal begins anew, whatever it was started from", async () => {
  await write(p.dir, { rc: `. '${p.share}/hook.sh'\n` });
  let seen = "";
  const known = p.run('echo "$HEATPIPE_KNOWN|$HEATPIPE_KNOWN_BY"').out.split("|") as [string, string];
  const mine = (await Bun.file("/proc/self/stat").text()).replace(/\) .*/s, ")");
  const t = Bun.spawn(["bash", "--rcfile", "rc", "-i"], {
    ...{ cwd: p.dir, env: { ...p.env, FOO: "1", HEATPIPE_KNOWN: known[0], HEATPIPE_KNOWN_BY: mine, TERM: "dumb" } },
    terminal: {
      ...{ cols: 200, rows: 50 },
      data(_, b) {
        seen += Buffer.from(b).toString();
      },
    },
  });
  t.terminal!.write(`echo "A:$(${ASK}):"; BAR=1 bash -c "echo \\"B:\\$(${ASK}):\\""; exit\r`);
  await t.exited;
  expect([seen.match(/^A:.*:\r?$/m)?.[0].trim(), seen.match(/^B:.*:\r?$/m)?.[0].trim()]).toEqual(["A::", "B:BAR:"]);
});

test("new rules reach the stand-ins when the configuration changes, and only then is anything written", async () => {
  const q = await place(["tsc"]);
  expect(q.run("pnpm test").out).toBe("pnpm [test]");
  const names = async () => (await readdir(path.join(q.share, "stand-ins"))).sort();
  // Those that this laptop has: what starts others, and the rules' own.
  for (const name of ["mise", "node", "npx", "pnpm", "tsc"]) expect(await names()).toContain(name);
  expect(await names()).not.toContain("ffmpeg");
  expect(await refresh(q.as)).toBe(false);
  await Bun.sleep(10);
  await write(q.config, {
    "projects/two.toml": 'repo = "github.com/acme/two"\n[route]\ncommands = ["pnpm test"]\nrenders = ["ffmpeg"]\n',
  });
  expect(await refresh(q.as)).toBe(true);
  expect(q.run("pnpm test").out).toBe("CAUGHT [pnpm] [test]");
  expect(await names()).toContain("ffmpeg");
  await write(q.config, { "projects/two.toml": "this is [no toml\n" });
  await refresh(q.as); // (a mistake in one takes nothing away, not even its own)
  expect(q.run("npx tsc; pnpm test").out).toBe("CAUGHT [npx] [tsc]\nCAUGHT [pnpm] [test]");
  await rm(path.join(q.config, "projects/two.toml"));
  await refresh(q.as);
  expect(q.run("pnpm test").out).toBe("pnpm [test]");
  // A shell that is open may know where it was, and wouldn't look for the program elsewhere.
  expect(await names()).toContain("ffmpeg");
  expect(q.run("ffmpeg -i a b").out).toBe("ffmpeg [-i] [a] [b]");
});

test("however its folder is written in PATH, a stand-in starts the real program and not itself", async () => {
  const [odd, link] = [`${p.share}/stand-ins/`, path.join(await tempDir(), "link")];
  await symlink(`${p.share}/stand-ins`, link);
  for (const first of [odd, `${odd}/`, `${p.share}/./stand-ins`, link, `${link}:${odd}:${p.share}/stand-ins`]) {
    const r = Bun.spawnSync(
      ["timeout", "5", "sh", "-c", 'PATH=$FIRST:$PATH; export PATH; pnpm add "a  b"; pnpm test'],
      {
        env: { ...p.env, FIRST: first },
        stdin: "ignore",
      },
    );
    expect([first, r.stdout.toString()]).toEqual([first, "pnpm [add] [a  b]\nCAUGHT [pnpm] [test]\n"]);
  }
});

test("what a stand-in starts has the PATH there was, but for the stand-ins' own folder", async () => {
  const real = await tempDir();
  await writeFile(path.join(real, "npx"), '#!/bin/sh\necho "$PATH"\n', { mode: 0o755 });
  const folder = `${p.share}/stand-ins`;
  const rest = `${real}:/usr/bin:/bin`;
  // An empty one stands for the folder one is in: none may be lost, and above all none may come from nowhere.
  for (const [now, then] of [
    [`${folder}:${rest}`, rest],
    [`${folder}:${rest}:`, `${rest}:`],
    [`:${folder}:${rest}`, `:${rest}`],
    [`${folder}:/a b::/c*:${rest}`, `/a b::/c*:${rest}`],
    [`${rest}:${folder}`, rest],
    [rest, rest],
  ] as const) {
    const r = Bun.spawnSync(["/bin/sh", `${folder}/npx`, "x"], { cwd: p.dir, env: { ...p.env, PATH: now } });
    expect([now, r.stdout.toString()]).toEqual([now, `${then}\n`]);
  }
});

test("only the heatpipe that they start, or the installed one, writes them anew", async () => {
  const q = await place();
  const source = await tempDir({ "cli.ts": "" });
  const other = { ...q.as, program: ["/bin/true", path.join(source, "cli.ts")] };
  await write(q.config, { "projects/app.toml": 'repo = "github.com/acme/app"\n[route]\ncommands = ["pnpm lint"]\n' });
  expect(await refresh(other)).toBe(false); // (as when somebody tries heatpipe out from its source)
  expect(q.run("pnpm test").out).toBe("CAUGHT [pnpm] [test]");
  expect(await refresh({ ...other, isInstalled: true })).toBe(true);
  expect(await refresh(q.as)).toBe(false);
  // A part of it is gone: as if there were no heatpipe.
  await rm(source, { recursive: true });
  expect(q.run("pnpm lint").out).toBe("pnpm [lint]");
  expect(await refresh(q.as, { force: true })).toBe(true);
  expect(q.run("pnpm lint").out).toBe("CAUGHT [pnpm] [lint]");
});

test("where nobody has switched it on, nothing is written", async () => {
  const [configDir, share, state] = await Promise.all([tempDir(), tempDir(), tempDir()]);
  await rm(share, { recursive: true });
  expect(await refresh({ configDir, share, state, program: ["/bin/true"], path: "/usr/bin" })).toBe(false);
  expect(await Bun.file(path.join(share, "hook.sh")).exists()).toBe(false);
});

test("a command that isn't caught loses at most 5 ms", async () => {
  await mkdir(path.join(p.dir, "t"), { recursive: true });
  const took = (cmd: string[]) => {
    const all = Array.from({ length: 50 }, () => {
      const start = performance.now();
      Bun.spawnSync(cmd, {
        env: { ...p.env, PATH: `${p.share}/stand-ins:${p.env.PATH}` },
        stdin: "ignore",
        stdout: "ignore",
      });
      return performance.now() - start;
    });
    return all.sort((a, b) => a - b)[25]!;
  };
  const [direct, through] = [took([path.join(p.real, "pnpm"), "x"]), took([path.join(p.share, "stand-ins/pnpm"), "x"])];
  expect(through - direct).toBeLessThan(5);
});

test("with mise active in an interactive shell, also after it changed PATH", async () => {
  if (!Bun.which("mise")) return;
  await write(p.dir, { "mise.toml": "[tools]\n" });
  const rc = path.join(p.dir, "rc");
  await writeFile(rc, `eval "$('${Bun.which("mise")}' activate bash)"\n. '${p.share}/hook.sh'\nPS1='$ '\n`);
  let seen = "";
  const t = Bun.spawn(["bash", "--rcfile", rc, "-i"], {
    ...{ cwd: "/", env: { ...p.env, MISE_TRUSTED_CONFIG_PATHS: p.dir, TERM: "dumb" } },
    terminal: {
      ...{ cols: 200, rows: 50 },
      data(_, b) {
        seen += Buffer.from(b).toString();
      },
    },
  });
  for (const line of [
    `cd ${p.dir}`,
    'echo "A:$(pnpm test)"',
    "cd /; cd -",
    'echo "B:$(mise exec -- pnpm test)"',
    "mise --version >/dev/null; echo C:$?",
    `echo "D:$(${ASK}):"; echo "E:$(FOO=1 ${ASK}):"`,
    "exit",
  ]) {
    await Bun.sleep(250);
    t.terminal!.write(`${line}\r`);
  }
  await t.exited;
  const said = Object.fromEntries([...seen.matchAll(/^([A-E]):(.*?)\r?$/gm)].map((m) => [m[1], m[2]]));
  expect(said).toEqual({
    ...{ A: "CAUGHT [pnpm] [test]", B: "CAUGHT [mise] [exec] [--] [pnpm] [test]", C: "0" },
    ...{ D: ":", E: "FOO:" }, // (what mise itself sets isn't set for a command)
  });
});
