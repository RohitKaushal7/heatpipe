import { TOOLS } from "./versions.ts";

// Every setting there is, with what it does. A file is written from this, so whoever opens one finds all of them in it, and read by it, so a
// typo is noticed. A new setting belongs here first: then nothing compiles until it is written as well.

/** What a person calls the parts of a file: the top of config.toml, a cloud account and a machine of one's own in it, and a project's
 * file with its sections. */
const ABOUT = {
  top: {
    keep_output: "keep the last 200 lines that each command printed on this laptop for a week, for heatpipe status",
    waiting_costs:
      "dollars that a minute of waiting is worth to you. heatpipe status goes by it when it suggests settings",
  },
  cloud: {
    cloud: '"digitalocean" or "oracle"',
    owners: "GitHub owners whose repos may run here",
    folders: "other folders that may run here, with everything in them",
    region: "where the machines are. The closest region is the fastest",
    size: "the kind of machine. c-16 has 16 CPUs; there are c-4, c-8 and c-32 too",
    disk: "GB. A larger one is faster",
    monthly_limit: "dollars. When a month has cost this much, no new machine is started",
    idle_minutes: "a machine is deleted after this many minutes without use",
    max_run_hours: "hours. The longest that one command may take, at most 22",
    max_machines: "how many machines may be up at a time. When they are full, commands wait",
    extra_after:
      "minutes. One more machine starts if a command would have to wait this much longer, up to max_machines",
    extra_idle_minutes: "that extra machine is deleted after this many minutes without use",
  },
  own: {
    host: "its name in your SSH configuration",
    ssh_config: "another SSH configuration than ~/.ssh/config",
    owners: "GitHub owners whose repos may run here",
    folders: "other folders that may run here, with everything in them",
    memory: "GB that commands may use there. Without it, the limit stays as it is",
    cpus: "how many of its CPUs commands may use. Without it, the limit stays as it is",
  },
  project: {
    repo: "the repo that this is for",
    folder: "the folder that this is for, if it has no repo on a server",
    name: "what heatpipe calls it, if not by the name of the repo",
    branch: "the main branch. The packages that every run starts with are prepared from it",
    exclude: "new files that aren't sent, as in .gitignore. Secrets such as .env are never sent",
    env: 'environment variables to pass on when they are set, such as "CI"',
  },
  base: {
    install: "installs the packages",
    warm: "fills the caches. With || true at its end, it may fail",
    packages: "where the packages are",
    kept: "caches outside the project",
    deps: "when one of these changes, the packages are installed again",
  },
  tools: {
    ...(Object.fromEntries(TOOLS.map((tool) => [tool, "its version"])) as Record<string, string>),
    apt: "Ubuntu packages to install",
    script: "a script next to this file, for anything else. It runs once, as root",
  },
  route: {
    commands: "commands that run on the machine",
    renders: "the same for making videos: only if the machine has the same version of ffmpeg as this laptop",
    needs: 'files that git ignores and these commands read, such as ".env.test"',
    brings: 'files that git ignores and these commands write, and that you want back, such as "coverage/"',
    here_under: "seconds. A command that took less than this last time doesn't wait for a machine to start",
    always_here_under: "seconds. A command that always takes less than this runs on the laptop, even with a machine up",
    max_send: "MB. A command that would need more than this uploaded runs on the laptop",
  },
};
export type Part = keyof typeof ABOUT;
/** The names of all settings that such a part may have. */
export const known = (part: Part): string[] => Object.keys(ABOUT[part]);

/** Where the explanations begin, and how long a line may be with one after it. */
const [COLUMN, WIDEST] = [27, 140];
/** As in TOML. Undefined: it can't be set there, or it is of no use. */
type Value = string | number | boolean | string[] | undefined;
type Written = Value | { value: Value; about: string };
/** One that isn't set, with how it would look. It is written as a comment. */
export const unset = (example: string | number | string[]) => ({ example });
const toml = (v: Exclude<Value, undefined>): string => (Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(", ")}]` : JSON.stringify(v)); // biome-ignore format: a line
function line(key: string, what: string, about: string, isOff: boolean): string {
  const text = `${isOff ? "# " : ""}${key} = ${what}`;
  const whole = `${text.length > COLUMN ? `${text}  ` : text.padEnd(COLUMN)} # ${about}`;
  return whole.length <= WIDEST ? whole : `# ${about[0]!.toUpperCase()}${about.slice(1)}:\n${text}`;
}
/** These settings as lines of a file, each with what it does. All that the part has need a word: a value, unset(), or undefined. */
export function written<P extends Exclude<Part, "tools">>(
  part: P,
  values: { [K in keyof (typeof ABOUT)[P]]: Written | ReturnType<typeof unset> },
): string {
  return Object.entries(ABOUT[part])
    .flatMap(([key, about]) => {
      const v = values[key as keyof typeof values] as Written | ReturnType<typeof unset>;
      if (v === undefined) return [];
      if (typeof v === "object" && "example" in v) return [line(key, toml(v.example), about, true)];
      if (typeof v !== "object" || Array.isArray(v)) return [line(key, toml(v), about, false)];
      return v.value === undefined ? [] : [line(key, toml(v.value), v.about, false)];
    })
    .join("\n");
}
/** The same for the versions of tools, which heatpipe mostly finds out by itself. `script`: whether one may be set in this file. */
export function writtenTools(o: { versions: Record<string, string>; apt: string[] | null; script: boolean }): string {
  const { apt, script } = ABOUT.tools;
  const lines = Object.entries(o.versions).map(([tool, v]) => `${tool} = ${toml(v)}`);
  if (lines.length === 0) lines.push('# node = "22.23.2"');
  lines.push(o.apt ? line("apt", toml(o.apt), apt!, false) : line("apt", toml(["jq"]), apt!, true));
  if (o.script) lines.push(line("script", '"setup.sh"', script!, true));
  return lines.join("\n");
}
/** What goes above them. */
export const TOOLS_ABOUT = `# Versions of tools, where the project's own files don't say them, as .node-version, package.json or mise.toml do. There can be
# ${TOOLS.join(", ")}.`;
