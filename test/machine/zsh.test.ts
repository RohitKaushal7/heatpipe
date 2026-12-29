import { beforeAll, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { refresh } from "../../src/laptop/stand-ins.ts";
import { executable, tempDir, write } from "../fixtures.ts";
import { type Machine, startMachine } from "./machine.ts";

// The hook in zsh, which not every laptop has. The container stands in for one.

let m: Machine;
const AT = "/opt/laptop";
beforeAll(async () => {
  m = await startMachine("zsh");
  const [local, config] = await Promise.all([tempDir(), tempDir()]);
  const real = path.join(local, "real");
  await mkdir(real);
  for (const name of ["pnpm", "npx", "heatpipe"]) {
    await writeFile(path.join(real, name), `#!/bin/sh\nprintf '%s' "$(basename "$0")"; printf ' [%s]' "$@"; echo\n`);
    await executable(path.join(real, name));
  }
  await write(config, { "projects/app.toml": 'repo = "github.com/acme/app"\n[route]\ncommands = ["pnpm test"]\n' });
  const share = path.join(local, "share");
  const program = [path.join(real, "heatpipe")];
  await refresh({ configDir: config, share, state: local, program, path: `${real}:/usr/bin` }, { force: true });
  const packed = await new Response(Bun.spawn(["tar", "-C", local, "-cz", "."], { stdout: "pipe" }).stdout).bytes();
  await m.sh(
    `mkdir -p ${AT} /p && echo '${Buffer.from(packed).toString("base64")}' | base64 -d | tar -xz -C ${AT} && grep -rl '${local}' ${AT} | xargs sed -i 's#${local}#${AT}#g'; printf '[env]\\nX = "1"\\n' > /p/mise.toml`,
  );
}, 300_000);
/** In a zsh that has read the hook as its start-up file does, after mise. */
const zsh = (script: string) => {
  const rc = `eval "$(/usr/local/lib/heatpipe/mise activate zsh)"; . ${AT}/share/hook.sh`;
  return m.sh(
    `export PATH=${AT}/real:$PATH CI=1 LONG='some thing' MISE_TRUSTED_CONFIG_PATHS=/p; mkdir -p /z; echo '${rc.replaceAll("'", "'\\''")}' > /z/.zshrc; ZDOTDIR=/z zsh -ic '${script.replaceAll("'", "'\\''")}' 2>&1`,
  );
};

test("a heavy command is caught, also through mise and after a cd that makes mise change PATH, and others aren't", async () => {
  expect(await zsh("pnpm test 'a b'")).toBe("heatpipe [caught] [pnpm] [test] [a b]");
  expect(await zsh("cd /p; cd /; cd /p; pnpm test")).toBe("heatpipe [caught] [pnpm] [test]");
  expect(await zsh("mise exec -- pnpm test")).toBe("heatpipe [caught] [mise] [exec] [--] [pnpm] [test]");
  expect(await zsh("pnpm install")).toBe("pnpm [install]");
  expect(await zsh("mise --version >/dev/null && echo fine")).toEndWith("fine");
});

test("the variables there are get noted as in bash", async () => {
  const known = ` ${await zsh('echo "$HEATPIPE_KNOWN"')} `; // (the helper takes the spaces off)
  for (const word of [" CI=1 ", " LONG:10 ", " ZDOTDIR=/z "]) expect(known).toContain(word);
});
