import { setForIt } from "../src/laptop/variables.ts";

// Started by tests in a shell: says which variables count as set for this command.
console.log(setForIt(process.env, process.env.HEATPIPE_KNOWN).join(" "));
