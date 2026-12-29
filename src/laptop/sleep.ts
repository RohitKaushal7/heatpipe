/** What the system calls when it is about to stop, and for how long it may be held up for our sake. */
const HOLD = 3000;

/** Tells of sleep and shutdown, and holds them up until `leaving` is done, for 3 seconds at most. The network doesn't wait: it
 * is often gone a tenth of a second after the signal. Only where systemd's logind is; elsewhere nothing is told. */
export function watchSleep(
  o: { leaving(): Promise<void>; back(): void },
  programs: { gdbus: string | null; inhibit: string | null; setpriv?: string | null } = {
    ...{ gdbus: Bun.which("gdbus"), inhibit: Bun.which("systemd-inhibit") },
  },
): { stop(): void } {
  const quiet = { stdout: "ignore", stderr: "ignore" } as const;
  const { setpriv = Bun.which("setpriv") } = programs;
  let held: Bun.Subprocess<"pipe", "ignore", "ignore"> | null = null;
  const hold = () => {
    if (held || !programs.inhibit) return;
    const what = ["--what=sleep:shutdown", "--mode=delay", "--who=heatpipe", "--why=Delete an idle cloud machine"];
    try {
      held = Bun.spawn([programs.inhibit, ...what, "cat"], { stdin: "pipe", ...quiet }); // (until its input ends)
    } catch {}
  };
  const release = () => {
    held?.stdin.end();
    held = null;
  };
  let monitor: Bun.Subprocess<"ignore", "pipe", "ignore"> | null = null;
  try {
    const at = ["--system", "--dest", "org.freedesktop.login1", "--object-path", "/org/freedesktop/login1"];
    // The system ends it with us, however we end: it would never notice that nobody listens any more.
    const withUs = setpriv ? [setpriv, "--pdeathsig", "TERM"] : [];
    if (programs.gdbus)
      monitor = Bun.spawn([...withUs, programs.gdbus, "monitor", ...at], {
        ...{ stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      });
  } catch {}
  if (!monitor) return { stop() {} };
  hold();

  const { stdout } = monitor;
  void (async () => {
    let rest = "";
    for await (const chunk of stdout) {
      const lines = (rest + Buffer.from(chunk).toString()).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        const [, now] = line.match(/\.PrepareFor(?:Sleep|Shutdown) \((true|false),\)/) ?? [];
        if (now === "true") void Promise.race([o.leaving().catch(console.error), Bun.sleep(HOLD)]).then(release);
        else if (now === "false") {
          hold();
          o.back();
        }
      }
    }
  })().catch(console.error);
  return {
    stop() {
      monitor.kill();
      release();
    },
  };
}
