import { run } from "../shared/proc.ts";

/** The first two numbers of the version that an ffmpeg says it is. Null for a build that only says which commit it is. */
export const ffmpegVersion = (text: string): string | null => text.match(/^ffmpeg version n?(\d+\.\d+)/)?.[1] ?? null;

/** Why a film could come out differently on the machine, or null. `version`: the machine's, by the project's configuration.
 * `program`: the laptop's. */
export async function wrongFfmpeg(o: {
  version?: string;
  file: string | null;
  program: string | null;
}): Promise<string | null> {
  if (!o.program) return null; // (there is none that it could differ from)
  const r = await run([o.program, "-version"], { allowFail: true }).catch(() => null);
  const here = r && ffmpegVersion(Buffer.from(r.stdout).toString());
  if (!here) return "this laptop's ffmpeg doesn't report its version, so heatpipe can't compare it with the machine's";
  const there = o.version?.match(/^\d+\.\d+/)?.[0];
  if (there === here) return null;
  const set = `ffmpeg = "${here}" under [tools] in ${o.file}`;
  return there
    ? `the machine has ffmpeg ${there}, but this laptop has ${here} (to use the same version, set ${set})`
    : `${o.file} doesn't say which ffmpeg version the machine should have, and this laptop has ${here} (to use the same version, set ${set})`;
}
