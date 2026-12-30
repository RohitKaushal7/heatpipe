// Puts together what goes to npm: bun scripts/package.ts [folder] [program], dist/npm unless said otherwise. Without a program it builds
// one. Then: npm publish dist/npm
//
// It holds the compiled program and nothing that has to be run to install it (D-36).
import { chmod, copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const TOP = path.resolve(import.meta.dir, "..");
const out = path.resolve(process.argv[2] ?? path.join(TOP, "dist/npm"));
const built = process.argv[3];

const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: TOP });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
};
/** The tag of exactly what is here, or null. */
const tag =
  git("status", "--porcelain") === "" ? git("describe", "--tags", "--exact-match", "--match", "v[0-9]*") : null;

/** The packages whose code is in the program: what heatpipe depends on, and what that does. */
async function bundled(): Promise<{ name: string; version: string; license: string; dir: string }[]> {
  const read = async (dir: string) => JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
  const found = new Map<string, { name: string; version: string; license: string; dir: string }>();
  const look = async (name: string, isNeeded: boolean) => {
    const dir = path.join(TOP, "node_modules", name);
    if (found.has(name)) return;
    const p = await read(dir).catch(() => null);
    if (!p && !isNeeded) return; // (for another system)
    if (!p) throw new Error(`${name} isn't in node_modules: run bun install`);
    found.set(name, { name, version: p.version, license: p.license, dir });
    for (const n of Object.keys(p.dependencies ?? {})) await look(n, true);
    for (const n of Object.keys({ ...p.optionalDependencies, ...p.peerDependencies })) await look(n, false);
  };
  for (const n of Object.keys((await read(TOP)).dependencies)) await look(n, true);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function licences(): Promise<string> {
  const parts = [
    `The program heatpipe contains the software below, each part under its own licence.

Bun ${Bun.version}, MIT. Bun contains JavaScriptCore, which is under the LGPL-2, and other libraries. Their licences, and how to build Bun with another
JavaScriptCore: https://github.com/oven-sh/bun/blob/bun-v${Bun.version}/LICENSE.md
heatpipe's own source, with the script that builds the program: https://github.com/RohitKaushal7/heatpipe`,
  ];
  for (const p of await bundled()) {
    const files = (await readdir(p.dir)).filter((f) =>
      /^(LICEN[CS]E|COPYING|NOTICE|AUTHORS|PATENTS|FFMPEG-SOURCE)/i.test(f),
    );
    const texts = await Promise.all(
      files.sort().map(async (f) => `--- ${f}\n\n${(await readFile(path.join(p.dir, f), "utf8")).trim()}`),
    );
    parts.push([`${p.name} ${p.version}, ${p.license}`, ...texts].join("\n\n"));
  }
  return `${parts.join(`\n\n${"=".repeat(80)}\n\n`)}\n`;
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const program = path.join(out, "heatpipe");
if (built) await copyFile(built, program);
else if (
  (await Bun.spawn(["scripts/build.sh", program], { cwd: TOP, stdout: "ignore", stderr: "inherit" }).exited) !== 0
)
  process.exit(1);
await chmod(program, 0o755);
for (const f of ["README.md", "LICENSE"]) await copyFile(path.join(TOP, f), path.join(out, f));
await writeFile(path.join(out, "THIRD-PARTY-LICENSES.txt"), await licences());
await writeFile(
  path.join(out, "package.json"),
  `${JSON.stringify(
    {
      name: "heatpipe",
      version: tag?.slice(1) ?? "0.0.0-dev",
      ...(tag ? {} : { private: true }), // (npm refuses to publish it)
      description: "Runs heavy commands on a cloud machine, or on a desktop you own, as if they ran on your laptop",
      keywords: ["remote", "cloud", "tests", "build", "cli", "coding-agents", "digitalocean", "oracle-cloud"],
      homepage: "https://heatpipe.reuk.dev",
      repository: { type: "git", url: "git+https://github.com/RohitKaushal7/heatpipe.git" },
      bugs: "https://github.com/RohitKaushal7/heatpipe/issues",
      license: "MIT",
      author: "Rohit Kaushal",
      bin: { heatpipe: "heatpipe" },
      files: ["heatpipe", "THIRD-PARTY-LICENSES.txt"],
      os: ["linux"],
      cpu: ["x64"],
      libc: ["glibc"],
    },
    null,
    2,
  )}\n`,
);
console.log(
  tag ? `heatpipe ${tag.slice(1)} is in ${out}` : `${out}: not a release, since what is here has no tag of its own`,
);
