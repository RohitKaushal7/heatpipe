import { expect, test } from "bun:test";
import { nearest, offered, suggestSize } from "../src/laptop/choose.ts";
import type { Size } from "../src/laptop/cloud.ts";

const size = (slug: string, cpus: number, price: number, regions = ["blr1"]): Size => ({
  ...{ slug, cpus, price, regions, memory: cpus * 2048, disk: 100, isOffered: slug.startsWith("c-") },
});
const ALL = [
  size("c-32", 32, 1),
  size("c-4", 4, 0.125),
  size("c-16", 16, 0.5),
  size("s-8vcpu-16gb", 8, 0.14),
  size("c-8", 8, 0.25),
];

test("16 CPUs are suggested, or the most this account can have below that", () => {
  expect(suggestSize(ALL, "blr1").slug).toBe("c-16");
  expect(
    suggestSize(
      ALL.filter((s) => s.slug !== "c-16"),
      "blr1",
    ).slug,
  ).toBe("c-8");
  expect(suggestSize([size("s-8vcpu-16gb", 8, 0.14), size("s-1vcpu-1gb", 1, 0.01)], "blr1").slug).toBe("s-8vcpu-16gb");
  expect(() => suggestSize(ALL, "nyc1")).toThrow("nyc1");
  expect(offered(ALL, "blr1").map((s) => s.cpus)).toEqual([4, 8, 16, 32]);
});

test("the closest region that sells the size, and one that can't be measured comes last", async () => {
  const ms: Record<string, number | null> = { blr1: 77, sgp1: 40, fra1: 160, new1: null };
  const regions = Object.keys(ms).map((slug) => ({ slug, name: slug }));
  const got = await nearest(
    [...regions].reverse(),
    (r) => r !== "sgp1",
    async (r) => ms[r]!,
  );
  expect(got.map((r) => r.slug)).toEqual(["blr1", "fra1", "new1"]);
});
