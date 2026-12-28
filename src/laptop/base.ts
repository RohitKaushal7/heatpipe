import { type GitCtx, git, gitBytes } from "../shared/git.ts";
import type { BaseInfo, BaseSpec } from "../shared/protocol.ts";
import type { Connection } from "./connect.ts";
import { packCommit } from "./pack.ts";

/** Has the machine build a base of this commit. From `url` if it can, since that costs the laptop's uplink nothing. */
export async function requestBase(
  c: Connection,
  want: { gitDir: string; commit: string; spec: BaseSpec; url?: string },
  log: (line: string) => void,
): Promise<BaseInfo> {
  const ctx: GitCtx = { gitDir: want.gitDir };
  const { commit, spec } = want;
  const tree = await git(ctx, ["rev-parse", `${commit}^{tree}`]);
  const frames = c.messages()[Symbol.asyncIterator]();
  const answer = async (): Promise<BaseInfo | string> => {
    for (;;) {
      const next = await frames.next();
      if (next.done) throw new Error("the machine went away while building the base");
      const { msg } = next.value;
      if (msg.t === "log") log(msg.line);
      else if (msg.t === "base") return msg.info;
      else if (msg.t === "error" && msg.code === "archive") return msg.message;
      else if (msg.t === "error") throw new Error(msg.message);
    }
  };

  if (want.url && !c.hello.have.commits.includes(commit)) {
    const alone = await gitBytes(ctx, ["pack-objects", "--stdout", "-q"], `${commit}\n`);
    c.send({ t: "buildBase", req: { commit, tree, spec, source: { kind: "archive", url: want.url } } }, alone);
    const got = await answer();
    if (typeof got !== "string") return got;
    log(`${got}; sending it from your laptop`);
  }
  const pack = await packCommit(ctx, commit, { cutAt: commit, have: c.hello.have });
  if (pack.bytes.length > 0) log(`sending ${Math.ceil(pack.bytes.length / 1e6)} MB`);
  c.send({ t: "buildBase", req: { commit, tree, spec, source: { kind: "pack" } } }, pack.bytes);
  const got = await answer();
  if (typeof got === "string") throw new Error(got);
  return got;
}
