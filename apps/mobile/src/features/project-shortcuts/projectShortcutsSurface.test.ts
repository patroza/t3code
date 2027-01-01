import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

const readSource = (relativePath: string) =>
  NodeFS.readFileSync(NodeURL.fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");

// Asserts only the fork's hooks into upstream files, so an upstream merge that drops one fails here.
it.each([
  ["../home/HomeScreen.tsx", "<ProjectShortcuts"],
  // Also above the empty list, and above one that a filter emptied.
  ["../home/HomeScreen.tsx", "            {emptyShortcuts}"],
  ["../home/HomeScreen.tsx", "{hasSearchQuery ? null : emptyShortcuts}"],
  ["../threads/ThreadNavigationSidebar.tsx", "<ProjectShortcuts"],
  ["../../../../mobile-nitro/src/features/home/HomeScreen.tsx", "useProjectShortcutChips("],
  // Android has no filter chips, but these: above the threads and above the empty list.
  ["../../../../mobile-nitro/src/features/home/HomeScreen.tsx", "? shortcutChips : rowChips"],
  [
    "../../../../mobile-nitro/src/features/home/HomeScreen.tsx",
    "<MenuChips groups={shortcutChips}",
  ],
  // iOS has its own above the empty list, below the translucent bar.
  [
    "../../../../mobile-nitro/src/features/home/HomeScreen.tsx",
    "<EmptyListShortcuts chips={shortcutChips}",
  ],
  // One key whatever is selected, or the list makes a new row, which starts unscrolled.
  ["../../../../mobile-nitro/src/features/home/HomeScreen.tsx", 'key: "chips",'],
  // The same elements around it with and without measuring, or React makes a new row.
  ["../../../../mobile-nitro/src/features/home/HomeScreen.tsx", "?? unmeasuredRenderers;"],
  ["../../../../web/src/components/Sidebar.tsx", "<SidebarProjectShortcuts"],
])("%s keeps %s", (file, hook) => {
  expect(readSource(file)).toContain(hook);
});
