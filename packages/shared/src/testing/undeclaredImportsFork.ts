// oxlint-disable effecttsgo/node-builtin-import -- Vite config code has no Effect runtime.
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";
import "vite-plus/test/config";

const hoisted = NodePath.resolve(
  import.meta.dirname,
  "../../../../node_modules/.pnpm/node_modules",
);

/**
 * Resolves imports that packages use but do not declare. A package in pnpm's shared store has no
 * hoisted `node_modules` above it, so point Node and Vite at the worktree's own.
 */
export const undeclaredImports = (): Plugin => ({
  name: "t3code-fork:undeclared-imports",
  enforce: "post",
  config() {
    // Test workers read NODE_PATH when they start.
    process.env.NODE_PATH = [process.env.NODE_PATH, hoisted]
      .filter(Boolean)
      .join(NodePath.delimiter);
    // Node ignores NODE_PATH for ES modules, so Vite has to load this package.
    return { test: { server: { deps: { inline: [/\/@alchemy\.run\/test\//] } } } };
  },
  resolveId(source, importer) {
    if (!importer?.includes("/node_modules/") || !/^[@a-z]/i.test(source)) return null;
    return this.resolve(source, NodePath.join(hoisted, "importer.js"), { skipSelf: true });
  },
});
