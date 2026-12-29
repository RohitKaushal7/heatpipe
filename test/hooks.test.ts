import { expect, test } from "bun:test";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { places } from "../src/laptop/hooks.ts";
import { sh, tempDir, write } from "./fixtures.ts";

const read = (...p: string[]) => Bun.file(path.join(...p)).text();
const SHARE = "/home/x/.local/share/heatpipe";

test("the line is added at the end of each shell's start-up file there is, once, also through a link", async () => {
  const [home, dotfiles] = [await tempDir({ ".zshrc": "echo z\n" }), await tempDir({ bashrc: "echo b" })];
  await symlink(path.join(dotfiles, "bashrc"), path.join(home, ".bashrc"));
  expect((await places({ home, share: SHARE, has: (shell) => shell !== "zsh" })).length).toBe(1); // (a file that nothing reads)
  const all = await places({ home, share: SHARE, has: () => true });
  expect(all.map((p) => [path.basename(p.file), p.isThere])).toEqual([
    [".bashrc", false],
    [".zshrc", false],
  ]);
  for (const p of all) await p.add();
  const line = `if [ -f ${SHARE}/hook.sh ]; then . ${SHARE}/hook.sh; fi`;
  expect(await read(dotfiles, "bashrc")).toBe(
    `echo b\n\n# heatpipe: heavy commands go to a cloud machine by themselves\n${line}\n`,
  );
  expect(await read(home, ".zshrc")).toStartWith("echo z\n\n# heatpipe");
  const again = await places({ home, share: SHARE, has: () => true });
  expect(again.map((p) => p.isThere)).toEqual([true, true]);
  for (const p of again) await p.add();
  expect((await read(dotfiles, "bashrc")).split(line).length).toBe(2);
});

test("under the home folder it is written with ~, as a person would", async () => {
  const home = await tempDir({ ".bashrc": "" });
  const [p] = await places({ home, share: path.join(home, ".local/share/heatpipe") });
  expect(p!.shown).toBe("if [ -f ~/.local/share/heatpipe/hook.sh ]; then . ~/.local/share/heatpipe/hook.sh; fi");
  // Without heatpipe it does nothing, and isn't a mistake either, as the last line of a file is read for one.
  expect(sh(home, "bash", "-c", `export HOME='${home}'; set -e; ${p!.shown}; echo $?`)).toBe("0");
});

test("Claude Code gets a hook of its own, beside the ones there are, in the file's own style", async () => {
  const home = await tempDir();
  const share = path.join(home, ".local/share/heatpipe");
  await mkdir(path.join(home, ".claude"));
  const [none] = await places({ home, share });
  expect([none!.file, none!.isThere]).toEqual([path.join(home, ".claude/settings.json"), false]);
  const theirs = {
    model: "x",
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo theirs" }] }], Stop: [] },
  };
  await write(home, { ".claude/settings.json": `${JSON.stringify(theirs, null, 4)}\n` });
  const [p] = await places({ home, share });
  await p!.add();
  const text = await read(home, ".claude/settings.json");
  const now = JSON.parse(text);
  expect([now.model, now.hooks.Stop, now.hooks.SessionStart.length]).toEqual(["x", [], 2]);
  expect(now.hooks.SessionStart[0]).toEqual(theirs.hooks.SessionStart[0]!);
  expect(text).toStartWith('{\n    "model"');
  expect((await places({ home, share }))[0]!.isThere).toBe(true);

  // What it does: before each command of a session, the hook is read.
  const { command } = now.hooks.SessionStart[1].hooks[0];
  await write(share, { "hook.sh": "FROM_HOOK=yes\n" });
  const env = path.join(home, "env");
  sh(home, "bash", "-c", `export HOME='${home}' CLAUDE_ENV_FILE='${env}'; ${command}; ${command}`);
  expect(sh(home, "bash", "-c", `export HOME='${home}'; . '${env}'; echo $FROM_HOOK`)).toBe("yes");
  expect(sh(home, "bash", "-c", `export HOME='${home}'; unset CLAUDE_ENV_FILE; ${command}; echo $?`)).toBe("0");
});

test("settings that aren't well-formed are left alone, and it says so", async () => {
  const home = await tempDir({ ".claude/settings.json": "{ // mine\n}" });
  const [p] = await places({ home, share: SHARE });
  await expect(p!.add()).rejects.toThrow("settings.json");
  expect(await read(home, ".claude/settings.json")).toBe("{ // mine\n}");
});
