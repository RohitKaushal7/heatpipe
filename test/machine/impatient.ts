import { LaterError, needMachine } from "../../src/laptop/ask.ts";
import { resolveProject } from "../../src/laptop/config.ts";
import { configDir } from "../../src/laptop/places.ts";

// A command that waits for a machine for so many milliseconds, as routed ones do. Says how that went, as JSON.

const patience = Number(process.argv[2]);
const [dir, start, lines] = [process.cwd(), performance.now(), [] as string[]];
const p = await resolveProject(dir, configDir());
const machine = needMachine({
  ...{ account: p.account.name, project: { key: p.key, name: p.project.name }, dir, maxMs: 0 },
  ...{ base: p.project.base !== null, patience, command: "impatient", say: (line: string) => lines.push(line) },
});
const got = await machine.first().then(
  (link) => `a machine, ${link.hello.base ? "with" : "without"} a base`,
  (e) => (e instanceof LaterError ? "later" : `${e}`),
);
machine.close();
console.log(JSON.stringify({ got, ms: performance.now() - start, lines }));
process.exit(0);
