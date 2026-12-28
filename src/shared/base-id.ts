import type { BaseSpec, Setup } from "./protocol.ts";

/** A base's name says what it was made of, so that both sides can tell whether one is there without looking into it. */
export function baseId(commit: string, tree: string, deps: string, spec: BaseSpec, setup: Setup | null): string {
  const { install, warm, packages, kept } = spec;
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([commit, tree, deps, { install, warm, packages, kept, deps: spec.deps }, setup?.key]))
    .digest("hex")
    .slice(0, 12);
}
