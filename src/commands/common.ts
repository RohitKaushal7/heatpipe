/** heatpipe's own failure, told apart from the command's as Docker does. */
export const FAILED = 125;
/** Someone called it in a way that makes no sense; the message says what does. */
export class UsageError extends Error {}
export function raise(message: string): never {
  throw new UsageError(message);
}

/** As a person would write it. */
export const tilde = (file: string) => file.replace(process.env.HOME ?? "\0", "~");

/** A command for the record. Many begin alike, with a folder and variables, so what tells them apart may come late. */
export const asTyped = (argv: string[]) => argv.join(" ").slice(0, 2000);

/** To the person or agent, never to stdout: that is the command's. */
export const say = (line: string) => process.stderr.write(`${line}\n`);

/** Writes to our own stdout or stderr, and waits while whoever reads it is behind. */
export async function write(to: NodeJS.WriteStream, bytes: Uint8Array): Promise<void> {
  if (bytes.length > 0 && !to.write(bytes)) await new Promise<void>((done) => to.once("drain", done));
}
