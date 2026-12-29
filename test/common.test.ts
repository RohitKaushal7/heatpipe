import { expect, test } from "bun:test";
import { asTyped } from "../src/commands/common.ts";

test("two commands that begin alike are two in the record", () => {
  const before = `export CACHE=/tmp/${"x".repeat(300)}; cd packages/core && `;
  const [one, two] = ["pnpm test", "pnpm lint"].map((c) => asTyped(["bash", "-c", before + c]));
  expect(one).toBe(`bash -c ${before}pnpm test`);
  expect(two).not.toBe(one);
  // A script of any length that is typed in one piece doesn't fill the record.
  expect(asTyped(["bash", "-c", "x".repeat(100_000)]).length).toBe(2000);
});
