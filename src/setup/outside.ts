import { spawn } from "node:child_process";

// What heatpipe does on somebody's desktop while it asks them something: their clipboard, their browser, their editor.

/** How to put something on this desktop's clipboard. Over SSH it would be another desktop's, and then only the terminal can. */
function clipboard(): string[] | null {
  const own = process.env.HEATPIPE_CLIPBOARD;
  if (own !== undefined) return own ? [own] : null;
  if (process.platform === "darwin") return ["pbcopy"];
  if (process.env.SSH_CONNECTION) return null;
  if (process.env.WAYLAND_DISPLAY && Bun.which("wl-copy")) return ["wl-copy", "--type", "text/plain"]; // (it would guess, and a browser may not take a guess)
  if (process.env.DISPLAY && Bun.which("xclip")) return ["xclip", "-selection", "clipboard"];
  if (process.env.DISPLAY && Bun.which("xsel")) return ["xsel", "--clipboard", "--input"];
  return null;
}
/** "asked": the terminal was told to, and doesn't say whether it did. */
export async function copy(text: string): Promise<"copied" | "asked"> {
  const program = clipboard();
  if (program) {
    // (one that stays, to hand out what it has, mustn't hold on to our terminal)
    const proc = Bun.spawn(program, { stdin: Buffer.from(text), stdout: "ignore", stderr: "ignore" });
    const code = await Promise.race([proc.exited, Bun.sleep(2000).then(() => 1)]);
    if (code === 0) return "copied";
  }
  process.stderr.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
  return "asked";
}

/** Opens a page in their browser, if there is one. */
export function openPage(url: string): void {
  const program = process.env.HEATPIPE_BROWSER ?? (process.platform === "darwin" ? "open" : "xdg-open");
  const proc = spawn(program, [url], { stdio: "ignore", detached: true });
  proc.on("error", () => {}); // (without one the address is on the screen all the same)
  proc.unref();
}

/** Lets them read a text in their pager, or have it on the screen. */
export async function read(text: string): Promise<void> {
  const [program = "less", ...args] = (process.env.PAGER || "less").split(" ");
  if (!Bun.which(program)) return void process.stderr.write(`\n${text}\n\n`);
  await Bun.spawn([program, ...args], { stdin: Buffer.from(text), stdout: "inherit", stderr: "inherit" }).exited;
}
/** Opens a file in their editor, and waits until that is closed. False if there is none. */
export async function edit(file: string): Promise<boolean> {
  const named = (process.env.VISUAL || process.env.EDITOR || "").split(" ").filter(Boolean);
  const [program, ...args] = named.length > 0 ? named : ["nano", "vim", "vi"].filter((p) => Bun.which(p)).slice(0, 1);
  if (!program || !Bun.which(program)) return false;
  await Bun.spawn([program, ...args, file], { stdio: ["inherit", "inherit", "inherit"] }).exited;
  return true;
}
