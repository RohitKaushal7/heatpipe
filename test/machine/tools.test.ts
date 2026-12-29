import { afterAll, beforeAll, expect, test } from "bun:test";
import type { DropletHost } from "../cloud/fake.ts";
import { sh, write } from "../fixtures.ts";
import { type Cloudy, closeCloudy, cloudy } from "./cloudy.ts";
import { dockerDroplets } from "./droplets.ts";
import { byHand, closeLaptops, laptop, repo } from "./laptop.ts";
import { type Machine, startMachine } from "./machine.ts";

// The real mise downloads tens of megabytes for each tool. This one makes a program that says which one it is, and is called
// in the same way: `env --json tool@version…` and `where tool@version`.
const MISE = `#!/bin/bash
echo "$*" >> /var/log/mise-calls
cmd=$1; shift
data=$MISE_DATA_DIR
if [ "$cmd" = where ]; then t=\${1%@*} v=\${1#*@}; [ -d $data/installs/$t/$v ] && echo $data/installs/$t/$v; exit; fi
path=; for a in "$@"; do case $a in --*) continue;; esac
  t=\${a%@*} v=\${a#*@}; [ $v = 99 ] && { echo "mise ERROR no such version $a" >&2; exit 1; }
  d=$data/installs/$t/$v; mkdir -p $d/bin; printf '#!/bin/sh\\necho %s %s\\n' $t $v > $d/bin/$t; chmod +x $d/bin/$t; path=$path$d/bin:
done
printf '{"PATH":"%s%s","GOBIN":"/x","GOROOT":"/goroot"}\\n' "$path" "$PATH"
`;
const fakeMise = `cat > /usr/local/lib/heatpipe/mise <<'EOF'\n${MISE}\nEOF\nchmod 755 /usr/local/lib/heatpipe/mise`;

let host: DropletHost;
let hand: Machine;
beforeAll(async () => {
  [host, hand] = await Promise.all([dockerDroplets(), startMachine("tools")]);
  await hand.sh(fakeMise);
}, 300_000);
afterAll(async () => {
  await closeLaptops();
  await closeCloudy();
  await host?.removeAll();
});
const own = (more = "", projects: Record<string, string> = {}) =>
  laptop({ config: byHand(hand) + more }).then(async (l) => {
    await write(l.configDir, projects);
    return l;
  });

test.concurrent("two projects with different versions each get their own, beside each other", async () => {
  const l = await own("", { "projects/two.toml": 'repo = "github.com/acme/two"\n[tools]\nnode = "24.1.0"\n' });
  const one = await repo({ ".node-version": "20.9.9\n", "package.json": '{"packageManager":"pnpm@11.1.2"}' }, "one");
  const two = await repo({ "a.txt": "a\n" }, "two");
  const [a, b] = await Promise.all([
    l.heatpipe(one, ["run", "--", "sh", "-c", "node; pnpm"]),
    l.heatpipe(two, ["run", "--", "sh", "-c", "node; command -v pnpm || echo no pnpm"]),
  ]);
  expect([a.stdout, b.stdout]).toEqual(["node 20.9.9\npnpm 11.1.2\n", "node 24.1.0\nno pnpm\n"]);
  expect(a.stderr).toContain("node@20.9.9");
  expect((await l.heatpipe(one, ["run", "--", "node"])).stderr).toBe(""); // (it is there now: nothing to say)
}, 30_000);

test.concurrent("system tools stay in reach, and what would lead a command to write in shared folders is left out", async () => {
  const l = await own();
  const dir = await repo({ ".node-version": "22.23.2\n" }, "path");
  const r = await l.heatpipe(dir, ["run", "--", "sh", "-c", 'git --version; echo "[$GOBIN] [$GOROOT]"; echo $PATH']);
  const [version, go, PATH] = r.stdout.split("\n");
  expect(version).toStartWith("git version");
  expect(go).toBe("[] [/goroot]");
  expect(PATH).toBe(
    "/var/lib/heatpipe/tools/installs/node/22.23.2/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/lib/heatpipe/stand-ins",
  );
}, 30_000);

test.concurrent("mise exec -- runs the command with the project's versions, and refuses to run it with others", async () => {
  const l = await own();
  const dir = await repo({ ".node-version": "22.23.2\n" }, "exec");
  const go = (...command: string[]) => l.heatpipe(dir, ["run", "--", ...command]);
  for (const as of [["exec"], ["x"], ["-q", "exec"], ["exec", "-y"]])
    expect(await go("mise", ...as, "--", "node", "a b")).toMatchObject({ code: 0, stdout: "node 22.23.2\n" });
  expect((await go("bash", "-c", "mise exec -- node | sed s/node/through/")).stdout).toBe("through 22.23.2\n");
  expect(await go("mise", "exec", "--", "sh", "-c", 'echo "$1"; exit 3', "sh", "a  b")).toMatchObject({
    code: 3,
    stdout: "a  b\n",
  });
  const other = await go("mise", "exec", "node@20", "--", "node");
  expect([other.code, other.stdout, other.stderr]).toEqual([1, "", expect.stringContaining("node@20")]);
  expect(await go("mise", "install")).toMatchObject({ code: 1, stderr: expect.stringContaining("mise exec -- ") });
}, 30_000);

test.concurrent("a version that doesn't exist ends the run with mise's own words", async () => {
  const l = await own();
  const r = await l.heatpipe(await repo({ ".node-version": "99\n" }, "none"), ["run", "--", "true"]);
  expect([r.code, r.stderr]).toEqual([125, expect.stringContaining("no such version node@99")]);
}, 30_000);

test.concurrent("a branch with another version gets it, and packages installed with it", async () => {
  const l = await own("", {
    "projects/shop.toml": `repo = "github.com/acme/shop"\n[base]\ninstall = "mkdir -p node_modules; node > node_modules/with"\npackages = ["node_modules"]\ndeps = ["lock.yaml"]\n`,
  });
  const dir = await repo({ ".node-version": "22.23.2\n", "lock.yaml": "1\n" }, "shop");
  const see = ["run", "--", "sh", "-c", "node; cat node_modules/with"];
  const main = await l.heatpipe(dir, see);
  expect(main.stdout).toBe("node 22.23.2\nnode 22.23.2\n");
  await write(dir, { ".node-version": "24.1.0\n" });
  const branch = await l.heatpipe(dir, see);
  expect(branch.stdout).toBe("node 24.1.0\nnode 24.1.0\n");
  expect(branch.stderr).toContain("installed first");
  sh(dir, "git", "checkout", "-q", ".");
  const back = await l.heatpipe(dir, see);
  expect([back.stdout, back.stderr]).toEqual([main.stdout, ""]);
}, 30_000);

const withSetup = async (s: Cloudy, script: string, apt = '["jq"]') =>
  write(s.l.configDir, {
    "projects/app.toml": `repo = "github.com/acme/app"\n[tools]\napt = ${apt}\nscript = "app.tools.sh"\n`,
    "projects/app.tools.sh": script,
  });
const fakeApt = `printf '#!/bin/sh\\necho "$*" >> /var/log/apt-calls\\n' > /usr/local/bin/apt-get; chmod +x /usr/local/bin/apt-get`;

test.concurrent("system packages and the script: once, as root, before the first command, also for two at once; again when they change", async () => {
  const s = await cloudy(host);
  await s.l.heatpipe(await repo({ "x.txt": "x\n" }, "other"), ["run", "--", "true"]); // (to have a machine)
  const [name] = s.names();
  const there = (cmd: string) => host.sh(name!, cmd);
  await there(fakeApt);
  await withSetup(s, "sleep 0.4; id -un >> /usr/local/share/ran; echo one > /usr/local/share/tool");
  const both = await Promise.all([1, 2].map(() => s.l.heatpipe(s.dir, ["run", "--", "cat", "/usr/local/share/tool"])));
  expect(both.map((r) => r.stdout)).toEqual(["one\n", "one\n"]);
  expect(await there("cat /usr/local/share/ran")).toBe("root");
  expect(await there("grep -c 'install.* jq' /var/log/apt-calls")).toBe("1");
  expect((await s.l.heatpipe(s.dir, ["run", "--", "true"])).stderr).toBe("");
  await withSetup(s, "id -un >> /usr/local/share/ran; echo two > /usr/local/share/tool");
  expect((await s.l.heatpipe(s.dir, ["run", "--", "cat", "/usr/local/share/tool"])).stdout).toBe("two\n");
  expect(await there("cat /usr/local/share/ran")).toBe("root\nroot");
}, 60_000);

test.concurrent("a script that fails ends the run with its last lines, and is tried again the next time", async () => {
  const s = await cloudy(host);
  await withSetup(s, "echo downloading; [ -e /usr/local/share/mended ] || { echo no such address >&2; exit 7; }", "[]");
  const r = await s.l.heatpipe(s.dir, ["run", "--", "echo", "never"]);
  expect([r.code, r.stdout]).toEqual([125, ""]);
  expect(r.stderr).toContain("no such address");
  expect(r.stderr).toContain("app.toml");
  await host.sh(s.names()[0]!, "touch /usr/local/share/mended");
  expect((await s.l.heatpipe(s.dir, ["run", "--", "echo", "now"])).stdout).toBe("now\n");
}, 60_000);

test.concurrent("on a machine made by hand neither runs, and what is missing is said once", async () => {
  const l = await own("", {
    "projects/hand.toml": 'repo = "github.com/acme/hand"\n[tools]\napt = ["ffmpeg", "jq"]\nscript = "hand.tools.sh"\n',
    "projects/hand.tools.sh": "touch /usr/local/share/never\n",
  });
  const dir = await repo({ "a.txt": "a\n" }, "hand");
  const first = await l.heatpipe(dir, ["run", "--", "cat", "a.txt"]);
  expect([first.code, first.stdout]).toEqual([0, "a\n"]);
  expect(first.stderr).toContain("ffmpeg, jq");
  expect(first.stderr).toContain("script");
  expect((await l.heatpipe(dir, ["run", "--", "true"])).stderr).toBe("");
  expect(await hand.sh("ls /usr/local/share/never 2>&1 | grep -c 'No such'")).toBe("1");
}, 30_000);

test.concurrent("a setup script that hangs ends with its run, and the next one isn't held up", async () => {
  const s = await cloudy(host, { saves: false });
  const setup = (script: string) =>
    write(s.l.configDir, {
      "projects/app.toml": 'repo = "github.com/acme/app"\n[tools]\nscript = "app.tools.sh"\n',
      "projects/app.tools.sh": script,
    });
  await setup("sleep 4060\n");
  const first = await s.l.start(s.dir, "echo never");
  await first.until("setting up", "err");
  await Bun.sleep(300);
  const [name] = s.names();
  expect(await host.sh(name!, "pgrep -fxc 'sleep 4060' || true")).toBe("1");
  first.proc.kill("SIGKILL");
  await setup("true\n");
  const next = await s.l.start(s.dir, "echo mended");
  expect(await Promise.race([next.end(), Bun.sleep(20_000)])).toMatchObject({ code: 0, stdout: "mended\n" });
  expect(await host.sh(name!, "pgrep -fxc 'sleep 4060' || true")).toBe("0");
}, 60_000);

test.concurrent("a setup script that never ends is stopped after a while, and the reason said", async () => {
  const s = await cloudy(host, { saves: false, machineTimes: { building: 1500 } });
  await write(s.l.configDir, {
    "projects/app.toml": 'repo = "github.com/acme/app"\n[tools]\nscript = "app.tools.sh"\n',
    "projects/app.tools.sh": "echo waiting for a key; sleep 4061\n",
  });
  const r = await s.l.heatpipe(s.dir, ["run", "--", "true"]);
  expect(r.code).toBe(125);
  expect(r.stderr).toMatch(/script was stopped after[\s\S]*waiting for a key/);
}, 60_000);

test.concurrent("the laptop's time zone and language, and C.UTF-8 for a language that can't be had", async () => {
  const s = await cloudy(host, { saves: false });
  const script = "date +%Z; echo $LANG; locale 2>&1 | grep -c 'Cannot set'; printf 'b\\nB\\na\\n' | sort | tr -d '\\n'";
  const said = async (env: Record<string, string>, l = s.l) =>
    (await l.heatpipe(s.dir, ["run", "--", "sh", "-c", script], { env: { LC_ALL: "", ...env } })).stdout.split("\n");
  expect(await said({ TZ: "Asia/Kolkata", LANG: "en_US.UTF-8" })).toEqual(["IST", "en_US.UTF-8", "0", "abB"]);
  expect(await said({ TZ: "UTC", LANG: "xx_YY.UTF-8" })).toEqual(["UTC", "C.UTF-8", "0", "Bab"]);
  expect((await said({ TZ: "UTC", LANG: "C" }))[1]).toBe("C.UTF-8");
  expect((await said({ TZ: "UTC", LANG: "de_DE.UTF-8" }, await own()))[1]).toBe("C.UTF-8"); // (no language is made on your own)
}, 60_000);

test.concurrent("ffmpeg is a tool with a version like the others", async () => {
  const l = await own("", { "projects/film.toml": 'repo = "github.com/acme/film"\n[tools]\nffmpeg = "9.1.0"\n' });
  const r = await l.heatpipe(await repo({ "a.txt": "a\n" }, "film"), ["run", "--", "ffmpeg"]);
  expect([r.code, r.stdout]).toEqual([0, "ffmpeg 9.1.0\n"]);
}, 30_000);
