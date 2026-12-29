import type { ErrorCode, Hello, ToLaptop, ToMachine } from "../shared/protocol.ts";
import { connectWire, type Wire } from "../shared/wire.ts";

/** A connection to a machine's runner. */
export type Link = {
  wire: Wire<ToLaptop, ToMachine>;
  frames: AsyncGenerator<{ msg: ToLaptop; body: Uint8Array; bytes: number }>;
  close(): void;
};
/** One that is about a project, and knows what the machine has of it. */
export type ProjectLink = Link & { hello: Hello; project: { key: string; name: string } };
/** The connection isn't there or broke. The machine may be fine. */
export class LinkLostError extends Error {}

/** The runner said no. */
export class RunnerError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode,
    /** The command had started. */
    readonly ran = false,
  ) {
    super(message);
  }
}

/** Enough to pick up a run, which needs nothing but its name. */
export async function openLink(socket: string): Promise<Link> {
  const wire = await connectWire<ToLaptop, ToMachine>(socket).catch((e) => {
    throw new LinkLostError(`lost the connection to the machine (${(e as Error).message})`);
  });
  return { wire, frames: wire.frames(), close: () => wire.close() };
}

export async function openProject(socket: string, project: { key: string; name: string }): Promise<ProjectLink> {
  const link = await openLink(socket);
  const { key, name } = project;
  await link.wire.send({ t: "open", project: { key, name } });
  const first = await link.frames.next();
  if (first.done) throw new LinkLostError("the machine's runner didn't answer");
  const { msg } = first.value;
  if (msg.t === "hello") return { ...link, hello: msg, project: { key, name } };
  link.close();
  if (msg.t === "error") throw new RunnerError(msg.message, msg.code);
  throw new Error(`expected a hello from the runner, but got ${msg.t}`);
}
