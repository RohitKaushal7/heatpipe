import { expect, test } from "bun:test";
import { filtersOf } from "../src/laptop/filters.ts";

/** Each filter with its options, as ffmpeg itself splits them. */
const of = (graph: string) =>
  filtersOf(graph).map((f) => [f.name, ...f.options.map(([k, v]) => (k ? `${k}=${v}` : v))]);

test("filters, their options and what stands without a name", () => {
  expect(of("scale=1280:-2,fps=30")).toEqual([
    ["scale", "1280", "-2"],
    ["fps", "30"],
  ]);
  expect(of("[0:v]scale=w=720:h=-2[a];[a][1:v] overlay=x=10:y=20 , format=yuv420p[v]")).toEqual([
    ["scale", "w=720", "h=-2"],
    ["overlay", "x=10", "y=20"],
    ["format", "yuv420p"],
  ]);
  expect(of("hflip;[0]null[a]")).toEqual([["hflip"], ["null"]]);
  expect(of("scale@big=2:2")).toEqual([["scale", "2", "2"]]);
  expect(of("")).toEqual([]);
});

test("quotes and backslashes, in the graph and in the options", () => {
  expect(of("drawtext=fontfile='a b/f.ttf':text='one, two; [three]':x=1")).toEqual([
    ["drawtext", "fontfile=a b/f.ttf", "text=one, two; [three]", "x=1"],
  ]);
  expect(of("drawtext=font='Poppins\\:style=Bold':text=a\\,b")).toEqual([
    ["drawtext", "font=Poppins:style=Bold", "text=a,b"],
  ]);
  expect(of("subtitles='my\\ film.srt',fps=30")).toEqual([["subtitles", "my film.srt"], ["fps", "30"]]); // biome-ignore format: short
  expect(of("drawtext=text='it'\\\\\\''s'")).toEqual([["drawtext", "text=it's"]]);
  expect(of("drawtext=text='never closed")).toEqual([["drawtext", "text=never closed"]]);
});
