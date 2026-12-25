import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

const readSource = (relativePath: string) =>
  NodeFS.readFileSync(NodeURL.fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");

// Asserts only the fork's hooks into upstream files, so an upstream merge that drops one fails here.
it.each([
  ["../home/HomeScreen.tsx", "<ProjectShortcuts"],
  ["../threads/ThreadNavigationSidebar.tsx", "<ProjectShortcuts"],
  ["../../../../mobile-nitro/src/features/home/HomeScreen.tsx", "useProjectShortcutChips("],
  ["../../../../web/src/components/Sidebar.tsx", "<SidebarProjectShortcuts"],
])("%s keeps %s", (file, hook) => {
  expect(readSource(file)).toContain(hook);
});
