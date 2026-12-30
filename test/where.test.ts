import { expect, test } from "bun:test";
import path from "node:path";
import { statusText } from "../src/commands/status.ts";
import type { Status } from "../src/laptop/messages.ts";
import { whereIn } from "../src/laptop/where.ts";
import { sh, tempDir, tempRepo } from "./fixtures.ts";
import { FLEETS, statusOf } from "./fleet.ts";

// Which folder and branch a command is in, for the record and for who looks.

test("the folder is told from the project's root, with the branch of that checkout", async () => {
  const dir = await tempRepo({ "apps/cli/a.txt": "a" });
  expect(await whereIn(dir, dir)).toEqual({ root: dir, folder: "", branch: "main" });
  expect(await whereIn(dir, path.join(dir, "apps/cli"))).toEqual({ root: dir, folder: "apps/cli", branch: "main" });
  const tree = path.join(await tempDir(), "tree");
  sh(dir, "git", "worktree", "add", "-q", "-b", "sam/12-less", tree);
  expect(await whereIn(tree, tree)).toEqual({ root: tree, folder: "", branch: "sam/12-less" });
  sh(tree, "git", "checkout", "-q", "--detach");
  expect((await whereIn(tree, tree)).branch).toBeNull();
});

test("a folder without git has no branch, and neither has one whose git can't be read", async () => {
  const dir = await tempDir({ "a.txt": "a" });
  expect(await whereIn(dir, dir)).toEqual({ root: dir, folder: "", branch: null });
  const odd = await tempDir({ ".git": "gitdir: /nowhere/at/all\n" });
  expect((await whereIn(odd, odd)).branch).toBeNull();
});

test("heatpipe status in a pipe says the folder, and nothing for a command at the root", () => {
  const NOW = Date.parse("2027-01-12T10:00:00Z");
  const s: Status = statusOf(FLEETS.full, NOW);
  Object.assign(s.running[0]!, { root: "/w/shop", folder: "apps/cli", branch: "main" });
  Object.assign(s.running[1]!, { root: "/w/shop", folder: "", branch: "main" });
  Object.assign(s.waiting![0]!, { root: "/w/shop", folder: "apps/\x1b[31mweb", branch: "main" });
  s.last = [{ ...s.running[0]!, id: "0ver", endedAt: NOW, code: 0 }];
  const text = statusText(s, NOW);
  expect(text).toMatch(/c1aa07 {2}pnpm test packages\/platform {2}\(shop in apps\/cli, /);
  expect(text).toMatch(/e90b14 {2}pnpm test packages\/core {2}\(shop, /);
  expect(text).toMatch(/pnpm test packages\/reel {2}\(shop in apps\/web, needs/);
  expect(text).toMatch(/0ver {2}.*\(shop in apps\/cli, /);
});
