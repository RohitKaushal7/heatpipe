// What the site says in more than one place, and what was measured.

export const REPO = "https://github.com/RohitKaushal7/heatpipe";

/** What to type to get it. npm, the AUR and Homebrew come here with the release. */
export const SETUP: { type: string; note?: string }[] = [
  { type: `git clone ${REPO} && cd heatpipe` },
  { type: "bun install && bun run link" },
  { type: "cd ~/code/your-project" },
  { type: "heatpipe init", note: "asks for a cloud token and sets up the first machine" },
];

/** From "Measured" in docs/machines.md. */
export const MEASURED = {
  when: "29 December 2026",
  how: "Medians, for a private pnpm monorepo with 7,300 files, a 16-CPU machine 78 ms away and a laptop on Wi-Fi.",
  rows: [
    { took: "0.28 s", what: "from pressing Enter until the command starts on the machine, right after an edit" },
    { took: "2.52 s", what: "to edit one line and get the result of a small test" },
    {
      took: "45 s",
      what: "for a command when no machine is running yet. The very first machine takes about 3 minutes",
    },
  ],
};
/** Dollars an hour for 16 CPUs, as DigitalOcean asks. Also in docs/machines.md: a night of 14 hours is $7. */
export const PRICE = 0.5;
