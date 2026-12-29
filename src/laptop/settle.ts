import { LIB, machineFiles } from "./machine-files.ts";
import { filesAsScript, onMachine, type SshTarget, unreachable } from "./tunnel.ts";

/** What machine/ amounts to. A machine that was set up by another heatpipe, or by none, is set up again. */
export const setupVersion = new Bun.CryptoHasher("sha256")
  .update(JSON.stringify(machineFiles))
  .digest("hex")
  .slice(0, 12);

/** Shell that waits until systemd has started everything, for a minute at most. */
export const BOOTED = `for i in $(seq 600); do
    case $(systemctl is-system-running 2>/dev/null) in running | degraded) break ;; esac; sleep 0.1
  done`;

/** Waits until a new machine lets us in, says so by `letIn`, and sets it up unless its image had that done. */
export async function settle(to: SshTarget, giveUp: AbortSignal, letIn?: () => void): Promise<void> {
  const mark = `${LIB}/setup-version`;
  const start = performance.now();
  for (;;) {
    // Short tries while it boots: a longer one would sit out the moment it is there. Longer ones after that, for a slow network.
    // A container has nothing to boot, and the way into it takes several times as long.
    const patience = !to.via && performance.now() - start < 90_000 ? 2 : 8;
    const r = await onMachine(to, `cat ${mark} 2>/dev/null; true`, undefined, patience);
    if (giveUp.aborted) throw new Error("given up");
    // Nor does asking again and again help: whoever wants it tries later, and a server may shut out one that knocks too often.
    if (r.code !== 0 && to.via) throw unreachable(to, r.stderr, r.code);
    if (r.code === 0) {
      letIn?.();
      if (Buffer.from(r.stdout).toString().trim() === setupVersion) return;
      break;
    }
    await Bun.sleep(200);
  }
  // One laptop at a time: a machine of somebody's own can have several, and they would change each other's files under way.
  const script = `
exec 9> /run/heatpipe-setup.lock
flock 9
[ "$(cat ${mark} 2>/dev/null)" != ${setupVersion} ] || exit 0
# A container that was made a moment ago may still be starting, and can't be told anything until then.
if [ -f /etc/heatpipe/box ]; then
  ${BOOTED}
fi
mkdir -p ${LIB}
${filesAsScript(LIB, machineFiles)}
# The cloud's own first steps come before ours: they change where packages come from.
if command -v cloud-init >/dev/null; then cloud-init status --wait >/dev/null 2>&1 </dev/null; fi
${to.via ? "" : "HEATPIPE_MADE=yes "}sh ${LIB}/setup.sh 2>&1 </dev/null 9>&- || exit
sync -f ${LIB} # (the mark says that all of it is there)
echo ${setupVersion} > ${mark}
`;
  const r = await onMachine(to, "sh -s", script, undefined, to.via ? giveUp : undefined);
  if (giveUp.aborted)
    throw new Error(`Setting heatpipe up on ${to.called ?? "the machine"} took too long, so heatpipe stopped trying.`);
  if (r.code !== 0) {
    const said = `${Buffer.from(r.stdout)}${r.stderr}`.trim().split("\n").slice(-15).join("\n");
    throw new Error(`${to.called ?? "The new machine"} couldn't be set up:\n${said}`);
  }
}
