// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
// Fork-only. Worktrees link their packages from pnpm's shared store instead of each writing a copy.
// One that already has its own copy keeps it: switching rewrites all of node_modules.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const usesSharedStore = (root: string) => {
  try {
    const manifest = NodeFS.readFileSync(NodePath.join(root, "node_modules/.modules.yaml"), "utf8");
    return !/"?virtualStoreDir"?: "?\.pnpm"?,?$/m.test(manifest);
  } catch {
    return true;
  }
};

/** Explicit, because the user's pnpm config and environment do not reach every install. */
export const sharedStoreFlag = (root: string) =>
  `--config.enable-global-virtual-store=${usesSharedStore(root)}`;

if (import.meta.main) {
  process.stdout.write(`${usesSharedStore(NodePath.resolve(import.meta.dirname, "../.."))}\n`);
}
