import { expect, test } from "bun:test";
import path from "node:path";
import { ffmpegVersion, wrongFfmpeg } from "../src/laptop/ffmpeg.ts";
import { placeAndLanguage } from "../src/laptop/variables.ts";
import { executable, tempDir } from "./fixtures.ts";

test("an ffmpeg's version, as its builds say it", () => {
  const said = (v: string) =>
    ffmpegVersion(`ffmpeg version ${v} Copyright (c) 2000-2026 the FFmpeg developers\nbuilt with gcc`);
  expect(said("n9.1")).toBe("9.1");
  expect(said("9.1.2")).toBe("9.1");
  expect(said("6.1.1-3ubuntu5")).toBe("6.1");
  expect(said("N-118234-gabcdef")).toBeNull();
  expect(ffmpegVersion("something else")).toBeNull();
});

test("a render needs the laptop's ffmpeg on the machine, and is told what to set", async () => {
  const dir = await tempDir({ ffmpeg: "#!/bin/sh\necho 'ffmpeg version n9.1 Copyright (c)'\n" });
  await executable(path.join(dir, "ffmpeg"));
  const wrong = (version: string | undefined, program = path.join(dir, "ffmpeg") as string | null) =>
    wrongFfmpeg({ version, file: "app.toml", program });
  expect(await wrong("9.1.0")).toBeNull();
  expect(await wrong("9.1")).toBeNull();
  expect(await wrong("9.10.0")).toContain("ffmpeg 9.10");
  expect(await wrong("6.1.1")).toBe(
    'the machine has ffmpeg 6.1, but this laptop has 9.1 (to use the same version, set ffmpeg = "9.1" under [tools] in app.toml)',
  );
  expect(await wrong(undefined)).toContain("app.toml doesn't say which ffmpeg version the machine should have");
  expect(await wrong("latest")).toContain("doesn't say which");
  expect(await wrong(undefined, null)).toBeNull(); // (there is none here that it could differ from)
  const odd = await tempDir({ ffmpeg: "#!/bin/sh\necho 'ffmpeg version N-118234-gabc Copyright'\n" });
  await executable(path.join(odd, "ffmpeg"));
  expect(await wrong("9.1.0", path.join(odd, "ffmpeg"))).toContain("doesn't report its version");
});

test("the time zone and the language that a command has here", () => {
  const all = { TZ: "Asia/Kolkata", LANG: "en_US.UTF-8", LC_TIME: "de_DE.UTF-8", LC_ALL: "", HOME: "/x" };
  expect(placeAndLanguage(all)).toEqual({ TZ: "Asia/Kolkata", LANG: "en_US.UTF-8", LC_TIME: "de_DE.UTF-8" });
  expect(placeAndLanguage({}).TZ).toMatch(/^(\w+\/\w+|UTC)/); // (the system's own)
  expect(placeAndLanguage({}).LANG).toBeUndefined();
});
