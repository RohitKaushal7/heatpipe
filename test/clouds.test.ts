import { afterAll, expect, test } from "bun:test";
import { cloudFor, openCloud } from "../src/laptop/clouds.ts";
import { fakeOracle } from "./cloud/fake-oracle.ts";

const oracle = fakeOracle();
afterAll(() => oracle.stop());
const DO = "dop_v1_something";

test("what is stored for one cloud is never used at the other", () => {
  expect(openCloud({ cloud: "digitalocean", size: "c-16" }, DO).title).toBe("DigitalOcean");
  expect(openCloud({ cloud: "oracle", size: "e5-16-32" }, oracle.token).title).toBe("Oracle Cloud");
  expect(() => openCloud({ cloud: "digitalocean", size: "c-16" }, oracle.token)).toThrow("Oracle Cloud");
  expect(() => openCloud({ cloud: "oracle", size: "e5-16-32" }, DO)).toThrow("DigitalOcean");
});

test("a machine that is there is looked after where it is, whatever the configuration says by now", () => {
  expect(cloudFor({ cloud: "oracle", size: "e5-16-32" }, DO).title).toBe("DigitalOcean");
  expect(cloudFor({ cloud: "digitalocean", size: "c-16" }, oracle.token).title).toBe("Oracle Cloud");
  expect(cloudFor(null, oracle.token).title).toBe("Oracle Cloud");
  expect(cloudFor(null, DO).title).toBe("DigitalOcean");
});
