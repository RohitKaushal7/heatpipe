// What the site says in more than one place, and what was measured.

export const REPO = "https://github.com/RohitKaushal7/heatpipe";

/** What to type to get it. npm, the AUR and Homebrew come here with the release. */
export const SETUP: { type: string; note?: string }[] = [
  { type: `git clone ${REPO} && cd heatpipe` },
  { type: "bun install && bun run link" },
  { type: "cd ~/code/your-project" },
  { type: "heatpipe init", note: "asks for a cloud token, ends with a real run" },
];

/** From "Measured" in docs/machines.md. */
export const MEASURED = {
  when: "29 December 2026",
  how: "A private pnpm monorepo of 7,300 files, a 16-CPU machine 78 ms away, a laptop on Wi-Fi. Medians.",
  rows: [
    { took: "0.28 s", what: "from asking until the command has started there, right after an edit" },
    { took: "2.52 s", what: "to change a line and have the result of a small test" },
    {
      took: "45 s",
      what: "until a command has run when there was no machine, from its saved image. The very first one takes about 3 minutes",
    },
  ],
};
/** Dollars an hour for 16 CPUs, as DigitalOcean asks. Also in docs/machines.md: a night of 14 hours is $7. */
export const PRICE = 0.5;
