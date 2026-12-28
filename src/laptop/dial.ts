import path from "node:path";
import { times } from "../shared/times.ts";
import { type Link, openLink, openProject, type ProjectLink } from "./link.ts";
import { socketDir } from "./places.ts";
import { type Dial, GoneError } from "./run.ts";
import { installRunner, openTunnel, type SshTarget, type Tunnel } from "./tunnel.ts";

/** Reaches a machine over an SSH connection of its own. */
export function dialHost(to: SshTarget, project: { key: string; name: string }): Dial & { close(): void } {
  const socket = path.join(socketDir(), `t-${process.pid}`);
  let tunnel: Tunnel | null = null;
  let closed = false;
  const open = async () => {
    tunnel?.close();
    tunnel = await openTunnel(to, socket);
    if (closed) tunnel.close();
  };
  return {
    async first(): Promise<ProjectLink> {
      await installRunner(to);
      await open();
      return openProject(socket, project);
    },
    async again(since): Promise<Link> {
      for (let wait = 100; ; wait = Math.min(wait * 2, 2000)) {
        try {
          await open();
          return await openLink(socket);
        } catch {
          if (performance.now() - since > times().lost) throw new GoneError();
        }
        await Bun.sleep(wait);
      }
    },
    close() {
      closed = true;
      void Bun.sleep(100).then(() => tunnel?.close()); // (what was said last is still on its way)
    },
  };
}
