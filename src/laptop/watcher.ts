import { rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { run } from "../shared/proc.ts";
import source from "../watcher/worker.ts" with { type: "text" };
import type { Db } from "./db.ts";
import { deleteToken, saveToken } from "./token.ts";

/** The secret that the laptop asks a watcher with, beside the account's token. */
export const keyName = (account: string) => `${account}-watcher-key`;
const nameOf = (tag: string, account: string) =>
  `heatpipe-watcher-${tag.replace(/^heatpipe-/, "")}-${account.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`.slice(0, 60);

export type Target = {
  account: string;
  /** This laptop's own tag. */
  tag: string;
  /** How wrangler is started. */
  program: string[];
  /** The id of the Cloudflare account it goes in. */
  cloudflare: string;
  db: Db;
};
/** wrangler as it is installed, or fetched for this once. */
export function wranglerHere(): string[] {
  const other = process.env.HEATPIPE_WRANGLER;
  if (other) return [other];
  return Bun.which("wrangler") ? ["wrangler"] : ["bunx", "wrangler@4"];
}

/** The Cloudflare accounts wrangler is logged in to, or null if it is to none. */
export async function cloudflareAccounts(program: string[]): Promise<{ id: string; name: string }[] | null> {
  const r = await run([...program, "whoami", "--json"], { allowFail: true });
  try {
    const said = JSON.parse(Buffer.from(r.stdout).toString()) as {
      loggedIn: boolean;
      accounts?: { id: string; name: string }[];
    };
    return said.loggedIn ? (said.accounts ?? []).map(({ id, name }) => ({ id, name })) : null;
  } catch {
    return null;
  }
}

/** Puts the watcher in place, or a new one over it, and says where it is. The token goes there and is kept nowhere here. Without
 * one, what is there gets the program and the times of this heatpipe, and keeps its token. */
export async function watcherOn(o: Target & { token: string | null; say(line: string): void }): Promise<string> {
  const { account, tag, db, token } = o;
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const dir = await mkdtemp(path.join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "heatpipe-watcher-")); // (memory, not a disk)
  // Also when this is stopped in the middle: the token is in there for a moment.
  const clear = () => rmSync(dir, { recursive: true, force: true });
  process.on("exit", clear);
  try {
    const config = {
      name: nameOf(tag, account),
      main: "worker.ts",
      compatibility_date: "2026-12-01",
      workers_dev: true,
      preview_urls: false,
      triggers: { crons: ["*/30 * * * *"] },
      vars: { TAG: tag, ...(process.env.HEATPIPE_DO_API ? { API: process.env.HEATPIPE_DO_API } : {}) },
      observability: { enabled: true },
    };
    await writeFile(path.join(dir, "worker.ts"), source as unknown as string);
    await writeFile(path.join(dir, "wrangler.json"), JSON.stringify(config, null, 2));
    const args = ["deploy", "--config", "wrangler.json"];
    if (token !== null) {
      await writeFile(path.join(dir, "secrets.json"), JSON.stringify({ DO_TOKEN: token, KEY: key }), { mode: 0o600 });
      args.push("--secrets-file", "secrets.json");
    }
    const said = await wrangler(o, args, dir);
    const url = said.match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0];
    if (!url) throw new Error(`Cloudflare accepted the watcher, but didn't return its address:\n${said}`);
    if (token !== null) await saveToken(keyName(account), key);
    db.setWatcher(account, { url, ok: true, message: null, askedAt: Date.now() });
    return url;
  } finally {
    clear();
    process.off("exit", clear);
  }
}

export async function watcherOff(o: Target): Promise<void> {
  // By --name and from an empty folder: some versions take a name without it for a file, and delete what the folder's own
  // configuration names.
  const empty = await mkdtemp(path.join(tmpdir(), "heatpipe-"));
  try {
    await wrangler(o, ["delete", "--name", nameOf(o.tag, o.account), "--force"], empty);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
  await deleteToken(keyName(o.account));
  o.db.setWatcher(o.account, null);
}

async function wrangler(o: Target, args: string[], cwd?: string): Promise<string> {
  const env = { CLOUDFLARE_ACCOUNT_ID: o.cloudflare, WRANGLER_SEND_METRICS: "false", CI: "1" };
  const r = await run([...o.program, ...args], { cwd, env, allowFail: true });
  const said = `${Buffer.from(r.stdout)}${r.stderr}`;
  if (r.code !== 0) throw new Error(`wrangler failed:\n${said.trim().split("\n").slice(-15).join("\n")}`);
  return said;
}

/** `ok` is null when it couldn't be asked, which says nothing about it: the laptop may have no network. */
export async function askWatcher(url: string, key: string): Promise<{ ok: boolean | null; message: string | null }> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "x-heatpipe-key": key },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { ok: null, message: null };
  }
  const said = (await res.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
  if (typeof said?.ok === "boolean")
    return { ok: said.ok, message: said.ok ? null : (said.message ?? "it didn't give a reason") };
  if (res.status === 404)
    return { ok: false, message: "it no longer exists or has a different key. Run heatpipe watcher on" };
  return { ok: null, message: null }; // (a login page, or Cloudflare itself has trouble)
}
