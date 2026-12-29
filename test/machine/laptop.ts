import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { openDb } from "../../src/laptop/db.ts";
import { executable, sh, tempDir, tempRepo } from "../fixtures.ts";
import type { Machine } from "./machine.ts";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
const made: { close(): Promise<void> }[] = [];
/** Ends every daemon these tests started, and its ssh. */
export async function closeLaptops(): Promise<void> {
  await Promise.all(made.splice(0).map((l) => l.close()));
}

/** A laptop of its own: configuration, state, sockets and so a daemon that no other test has. */
export type Laptop = Awaited<ReturnType<typeof laptop>>;
export async function laptop(o: { config: string; times?: Record<string, number>; env?: Record<string, string> }) {
  const [configDir, state] = await Promise.all([tempDir({ "config.toml": o.config }), tempDir()]);
  const sockets = path.join(await tempDir(), "s");
  // Stands in for notify-send, so that nothing of this shows up on the desktop of whoever runs the tests.
  const notes = path.join(await tempDir({ notify: '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.said"\n' }), "notify");
  await executable(notes);
  const env: Record<string, string | undefined> = {
    ...process.env,
    HEATPIPE_CONFIG: configDir,
    HEATPIPE_STATE: state,
    HEATPIPE_SOCKETS: sockets,
    HEATPIPE_KEYCHAIN: "off",
    HEATPIPE_NOTIFY: notes,
    HEATPIPE_WRANGLER: "/no/wrangler/in/tests", // (the real one is logged in to somebody's Cloudflare)
    HEATPIPE_TIMES: JSON.stringify(o.times ?? {}),
    ...o.env,
  };
  const commands = new Set<{ kill(how: "SIGKILL"): void }>();
  const spawn = (cwd: string, args: string[], more: Record<string, string | undefined> = {}, stdin?: string) => {
    const proc = Bun.spawn(["bun", CLI, ...args], {
      cwd,
      env: { ...env, ...more },
      stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    commands.add(proc);
    void proc.exited.then(() => commands.delete(proc));
    return proc;
  };
  const daemon = () => openDb(state).daemon()?.pid ?? null;
  const self = {
    ...{ env, configDir, state, sockets, spawn, daemon },
    db: () => openDb(state),
    /** What tells its machines from other laptops'. */
    async id() {
      const file = (await readdir(configDir)).find((f) => f.startsWith("laptop-id."));
      return (await Bun.file(path.join(configDir, file!)).text()).trim();
    },
    /** What the person was notified of. */
    notes: async () => ((await Bun.file(`${notes}.said`).exists()) ? await Bun.file(`${notes}.said`).text() : ""),
    async heatpipe(cwd: string, args: string[], more: { stdin?: string; env?: Record<string, string> } = {}) {
      const proc = spawn(cwd, args, more.env, more.stdin);
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, stdout, stderr };
    },
    /** A run that goes on, and what it says as it comes. */
    async start(cwd: string, script: string, more: { args?: string[]; env?: Record<string, string> } = {}) {
      const proc = spawn(cwd, ["run", ...(more.args ?? []), "--", "sh", "-c", script], more.env);
      const said = { out: "", err: "" };
      const collect = async (from: ReadableStream<Uint8Array>, to: "out" | "err") => {
        for await (const chunk of from) said[to] += Buffer.from(chunk).toString();
      };
      const both = Promise.all([collect(proc.stdout, "out"), collect(proc.stderr, "err")]);
      return {
        proc,
        said,
        async until(text: string, where: "out" | "err" = "out") {
          for (let i = 0; !said[where].includes(text); i++) {
            if (proc.exitCode !== null || i > 600)
              throw new Error(`"${text}" never came: ${said.out} / ${said.err} (${proc.exitCode})`);
            await Bun.sleep(25);
          }
        },
        async end() {
          const code = await proc.exited;
          await both;
          return { code, stdout: said.out, stderr: said.err };
        },
      };
    },
    /** Its ssh connections, by the sockets they serve. */
    ssh: () =>
      Bun.spawnSync(["pgrep", "-f", "--", `-L ${sockets}/`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(Number),
    cut: () => void Bun.spawnSync(["pkill", "-9", "-f", "--", `-L ${sockets}/`]),
    async close() {
      // The commands first: one that is still there would start another daemon.
      for (const c of commands) c.kill("SIGKILL");
      await Bun.sleep(20);
      const pid = existsSync(path.join(state, "heatpipe.db")) ? daemon() : null;
      if (pid) Bun.spawnSync(["kill", "-9", `${pid}`]);
      self.cut();
    },
  };
  made.push(self);
  return self;
}

/** The configuration for a machine someone made by hand, for the projects of the owner "acme". */
export const byHand = (m: Machine, more = "") =>
  `[accounts.work]\nhost = "${m.host}"\nssh_config = "${m.sshConfig}"\nowners = ["acme"]\n${more}`;

/** A project of acme's. */
export async function repo(files: Record<string, string> = { "a.txt": "a\n" }, name = "app"): Promise<string> {
  const dir = await tempRepo({ ".gitignore": "node_modules\n", ...files });
  sh(dir, "git", "remote", "add", "origin", `git@github.com:acme/${name}.git`);
  sh(dir, "git", "update-ref", "refs/remotes/origin/main", "main");
  return dir;
}
