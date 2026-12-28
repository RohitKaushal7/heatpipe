import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { makePack } from "../src/laptop/pack.ts";
import { takeSnapshot } from "../src/laptop/snapshot.ts";
import { applyTree, fingerprint, openStore } from "../src/machine/store.ts";
import { sh, tempDir, tempRepo } from "./fixtures.ts";

/** The same "random" numbers for the same seed. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every file under a folder with its kind, exec bit and contents, read straight from disk. Under `* text=auto eol=lf` git
 * turns CRLF into LF on the way in, so the comparison does too. */
async function listFiles(dir: string, under = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of await readdir(path.join(dir, under))) {
    if (name === ".git") continue;
    const rel = path.join(under, name);
    const full = path.join(dir, rel);
    const s = await lstat(full);
    if (s.isDirectory()) Object.assign(out, await listFiles(dir, rel));
    else if (s.isSymbolicLink()) out[rel] = `link ${await readlink(full)}`;
    else {
      const bytes = await readFile(full);
      const text = bytes.includes(0) ? bytes : Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
      out[rel] = `${s.mode & 0o100 ? "exec" : "file"} ${Bun.hash(text).toString(16)}`;
    }
  }
  return Object.fromEntries(Object.entries(out).sort());
}

const NAMES = [
  "a.txt",
  "b",
  "with space.txt",
  "new\nline",
  "quo\"te'.txt",
  "ünï.txt",
  "-dash",
  ":colon",
  "*star",
  "tab\t",
  "d1",
  "d2",
  "deep",
];
const SEED = Number(process.env.HEATPIPE_SEED ?? 1);

test(`1,000 random edits arrive exactly (seed ${SEED})`, async () => {
  const rnd = random(SEED);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const laptop = await tempRepo({ ".gitattributes": "* text=auto eol=lf\n", "a.txt": "one\n", "d1/b": "two\n" });
  const store = await openStore(path.join(await tempDir(), "store"));
  const machine = await tempDir();
  const ctx = { gitDir: store.gitDir, workTree: machine, index: `${await tempDir()}/index`, machine: true };
  const stateRoot = await tempDir();
  const somePath = () => path.join(...Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(NAMES)));
  const existing = async () => Object.keys(await listFiles(laptop)).filter((f) => f !== ".gitattributes");
  const kinds: Record<string, number> = {};

  const edit = async () => {
    const now = await existing();
    const kind = pick([
      "write",
      "write",
      "append",
      "append",
      "crlf",
      "binary",
      "delete",
      "rename",
      "chmod",
      "link",
      "linkOut",
      "swap",
    ]);
    const target = path.join(laptop, somePath());
    const old = now.length > 0 ? path.join(laptop, pick(now)) : null;
    const fresh = async (make: () => Promise<unknown>) => {
      // Whatever is in the way goes, file or folder: that is how a file becomes a folder and back.
      for (let d = path.dirname(target); d !== laptop; d = path.dirname(d))
        if ((await lstat(d).catch(() => null))?.isDirectory() === false) await rm(d);
      await rm(target, { recursive: true, force: true });
      await mkdir(path.dirname(target), { recursive: true });
      await make();
    };
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (kind === "write") await fresh(() => writeFile(target, `text ${rnd()}\n`.repeat(1 + Math.floor(rnd() * 50))));
    else if (kind === "crlf") await fresh(() => writeFile(target, `one\r\ntwo ${rnd()}\r\n`));
    else if (kind === "binary") await fresh(() => writeFile(target, Buffer.from([0, 13, 10, Math.floor(rnd() * 256)])));
    else if (kind === "link") await fresh(() => symlink(pick(NAMES), target));
    else if (kind === "linkOut") await fresh(() => symlink("/etc/passwd", target));
    else if (kind === "swap")
      await fresh(async () => {
        await mkdir(target);
        await writeFile(path.join(target, "in"), "in\n");
      });
    else if (!old) return;
    else if (kind === "delete") await rm(old);
    else if (kind === "rename" && old !== target && !target.startsWith(`${old}/`)) {
      const held = `${laptop}-held`;
      await rename(old, held);
      await fresh(() => rename(held, target));
    } else if ((await lstat(old)).isFile()) {
      if (kind === "append") await writeFile(old, `more ${rnd()}\n`, { flag: "a" });
      if (kind === "chmod") await chmod(old, (await lstat(old)).mode & 0o100 ? 0o644 : 0o755);
    }
  };

  let from: string | null = null;
  for (let round = 0; round < 250; round++) {
    for (let i = 0; i < 4; i++) await edit();
    if (round % 40 === 39) {
      sh(laptop, "git", "add", "-A");
      sh(laptop, "git", "commit", "-q", "--allow-empty", "-m", `round ${round}`);
    }
    const s = await takeSnapshot(laptop, { stateRoot });
    await store.add(await makePack(s, await store.have()), s.commit);
    await applyTree(ctx, from, s.tree);
    from = s.tree;
    const got = await fingerprint(ctx);
    if (got !== s.tree) throw new Error(`round ${round}: the machine has ${got}, the laptop ${s.tree}`);
    expect(await listFiles(machine)).toEqual(await listFiles(laptop));
  }
  expect(Object.keys(kinds).length).toBe(10);
}, 90_000);
