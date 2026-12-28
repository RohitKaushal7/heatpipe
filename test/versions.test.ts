import { expect, test } from "bun:test";
import path from "node:path";
import type { ToolsConfig } from "../src/laptop/config.ts";
import { statedVersions, wantedTools } from "../src/laptop/versions.ts";
import { sh, tempRepo, write } from "./fixtures.ts";

const stated = async (files: Record<string, string>) => {
  const dir = await tempRepo({ "a.txt": "a\n", ...files });
  return statedVersions({ gitDir: path.join(dir, ".git") }, sh(dir, "git", "rev-parse", "HEAD^{tree}"));
};
const cases: [string, Record<string, string>, Record<string, string>][] = [
  [".node-version", { ".node-version": "v22.23.2\n" }, { node: "22.23.2" }],
  [".nvmrc", { ".nvmrc": "22\n" }, { node: "22" }],
  [".nvmrc with a name", { ".nvmrc": "lts/iron\n" }, { node: "lts/iron" }],
  [".nvmrc for the newest long-term one", { ".nvmrc": "lts/*" }, { node: "lts" }],
  [
    "packageManager, with its checksum",
    { "package.json": '{"packageManager":"pnpm@11.1.2+sha512.abc"}' },
    { pnpm: "11.1.2" },
  ],
  ["packageManager bun", { "package.json": '{"packageManager":"bun@1.5.0"}' }, { bun: "1.5.0" }],
  ["engines are ranges, and say nothing", { "package.json": '{"engines":{"node":">=22"}}' }, {}],
  [
    "mise.toml",
    { "mise.toml": '[tools]\nnode = "22"\npnpm = { version = "11.1.2" }\nopentofu = "1.10"\n' },
    { node: "22", pnpm: "11.1.2" },
  ],
  [
    ".mise.toml with several versions of one",
    { ".mise.toml": '[tools]\npython = ["3.13", "3.12"]\n' },
    { python: "3.13" },
  ],
  [
    ".tool-versions",
    { ".tool-versions": "# ours\nnodejs 22.1.0\ngolang 1.27.4 # new\nterraform 1.9\n" },
    { node: "22.1.0", go: "1.27.4" },
  ],
  [".python-version", { ".python-version": "3.13.1\n3.12.0\n" }, { python: "3.13.1" }],
  [
    "rust-toolchain.toml",
    { "rust-toolchain.toml": '[toolchain]\nchannel = "1.92.0"\ncomponents = ["clippy"]\n' },
    { rust: "1.92.0" },
  ],
  ["rust-toolchain", { "rust-toolchain": "stable\n" }, { rust: "stable" }],
  ["go.mod's toolchain", { "go.mod": "module x\n\ngo 1.26\n\ntoolchain go1.27.5\n" }, { go: "1.27.5" }],
  ["go.mod without one", { "go.mod": "module x\n\ngo 1.26.1\n" }, { go: "1.26.1" }],
  [
    "mise.toml goes before the others",
    { ".node-version": "20\n", "mise.toml": '[tools]\nnode = "22"\n' },
    { node: "22" },
  ],
  ["nothing", {}, {}],
];
for (const [what, files, versions] of cases)
  test(`versions a project states: ${what}`, async () => {
    expect(await stated(files)).toEqual(versions);
  });

test("files that make no sense, or a version that could be taken for something else, are passed over", async () => {
  expect(
    await stated({
      "package.json": "{ not json",
      "mise.toml": "[[[",
      ".node-version": "$(rm -rf /)\n",
      ".python-version": "--help\n",
      "rust-toolchain.toml": "[other]\n",
    }),
  ).toEqual({});
});

test("they are read from the commit or snapshot at hand, not from what is on disk by now", async () => {
  const dir = await tempRepo({ ".node-version": "20\n" });
  const tree = sh(dir, "git", "rev-parse", "HEAD^{tree}");
  await write(dir, { ".node-version": "22\n" });
  expect(await statedVersions({ gitDir: path.join(dir, ".git") }, tree)).toEqual({ node: "20" });
});

test("what the project states goes before the configuration, unless that says the same more exactly", () => {
  const config: ToolsConfig = { versions: { node: "22.23.2", pnpm: "11.1.2", python: "3.13" }, apt: [], script: null };
  expect(wantedTools(config, {})).toEqual({ node: "22.23.2", pnpm: "11.1.2", python: "3.13" });
  expect(wantedTools(config, { node: "22" })).toMatchObject({ node: "22.23.2" });
  expect(wantedTools(config, { node: "2" })).toMatchObject({ node: "2" });
  expect(wantedTools(config, { node: "24" })).toMatchObject({ node: "24" });
  expect(wantedTools(config, { node: "22.1.0", go: "1.27" })).toMatchObject({ node: "22.1.0", go: "1.27" });
  expect(wantedTools(null, { bun: "1.5.0" })).toEqual({ bun: "1.5.0" });
});
