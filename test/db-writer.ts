// Run by db.test.ts as another process: changes one field of one entry, over and over.
import { openDb } from "../src/laptop/db.ts";

const [dir, field, times] = process.argv.slice(2);
const db = openDb(dir!);
process.stdout.write("ready\n");
for (let i = 1; i <= Number(times); i++) {
  if (field === "size") db.changeMachine("heatpipe-abcdef", { size: `size-${i}`, region: `size-${i}` });
  else db.changeMachine("heatpipe-abcdef", { address: `address-${i}` });
}
