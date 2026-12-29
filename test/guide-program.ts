// Asks a few questions, for guide.test.ts to answer in a terminal. What it got goes into a file.
import { openGuide } from "../src/setup/guide.ts";

const guide = openGuide()!;
const got: Record<string, unknown> = {};
const asks: Record<string, () => Promise<unknown>> = {
  choose: () =>
    guide.choose({
      title: "Where?",
      rows: [
        { value: "a", name: "First", price: "$1", about: "about the first one, at some length so that it takes room" },
        { value: "b", name: "Second", price: "$2", about: "about the second" },
        { value: "c", name: "Third", price: "$3", about: "about the third" },
      ],
      first: "b",
      settled: (v) => ["Runs at", v, "that one"],
    }),
  long: () =>
    guide.yes({
      title: "Really?",
      about: ["  a label     and what it says, which is longer than one line of a window as narrow as this one"],
      settled: () => ["Really", "yes", "with a note that is too long to stand beside the answer in it"],
    }),
  yes: () => guide.yes({ title: "Really?", settled: (yes) => ["Really", yes ? "yes" : "no"] }),
  type: () =>
    guide.type({
      ...{ title: "How much?", first: "50", label: "$", beside: (t) => `is ${Number(t) * 2} twice` },
      wrong: (t) => (Number(t) > 0 ? null : "That has to be a number."),
      press: [{ key: "e", does: "edit", run: () => "edited" }],
      settled: (t) => ["Limit", t],
    }),
  hidden: () => guide.type({ title: "Token?", hidden: true, settled: () => ["Token", "stored"] }),
  paste: () =>
    guide.paste({
      title: "Paste",
      shown: (text) => [`so far: ${text.length > 0 ? "something" : "nothing"}`],
      isDone: (text) => text.includes("end=1"),
      press: [
        {
          key: "o",
          does: "open",
          run: () => {
            got.opened = ((got.opened as number) ?? 0) + 1;
            return undefined;
          },
        },
        { key: "s", does: "show", run: () => "show" },
      ],
    }),
  working: async () => {
    const w = guide.working("Working", { steps: ["one", "two"] });
    w.begin("one", "with this");
    await Bun.sleep(500);
    w.begin("two");
    await Bun.sleep(400);
    w.end(["Worked", "for a second"]);
  },
  broken: async () => {
    const w = guide.working("Working", { steps: ["one", "two"] });
    w.begin("one");
    await Bun.sleep(200);
    w.end();
  },
};
process.on("SIGINT", () => process.exit(99));
guide.begin("a test");
for (const what of process.argv.slice(2)) got[what] = await asks[what]!();
guide.close();
await Bun.write(process.env.GOT!, JSON.stringify(got));
process.exit(0);
