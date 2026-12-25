import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

const readSource = (relativePath: string) =>
  NodeFS.readFileSync(NodeURL.fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");

// Asserts only the fork's hooks into upstream files, so an upstream merge that drops one fails here.
it.each([
  ["../threads/ThreadDetailScreen.tsx", "useLeadTurnItems("],
  ["../threads/ThreadDetailScreen.tsx", "<LeadThreadDock"],
  ["../threads/ThreadDetailScreen.tsx", "useShowsAgents("],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "useShowsAgents("],
  ["../threads/ThreadRouteScreen.tsx", "useLeadThreadMenuItems("],
  ["../home/HomeScreen.tsx", "leadPlacements: useLeadPlacements()"],
  ["../threads/ThreadNavigationSidebar.tsx", "leadPlacements: useLeadPlacements()"],
  ["../../../../mobile-nitro/src/features/home/HomeScreen.tsx", "useLeadInbox("],
  ["../../../../web/src/components/Sidebar.tsx", "withLeadPlacements("],
  ["../../../../server/src/server.ts", "LeadThreadReturnFork.layer"],
  ["../threads/thread-list-items.tsx", "useLeadRowLine(thread, selected)"],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "useLeadTurnItems("],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "<LeadThreadDock"],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "useLeadThreadMenuItems("],
  ["../../../../mobile-nitro/src/features/home/ThreadListRow.tsx", "<LeadRowStatus"],
  ["../../../../mobile-nitro/src/i18n/messages.ts", "withForkTranslations("],
  ["../../../../web/src/components/ChatView.tsx", "<HiddenLeadWork"],
  ["../../../../web/src/components/ChatView.tsx", "<LeadThreadQuestions"],
  ["../../../../web/src/components/CommandPalette.tsx", "useLeadPaletteItems("],
  ["../../../../web/src/components/chat/ThreadTimeline.tsx", "useLeadTimeline("],
  ["../../../../web/src/components/chat/ThreadDetailsCard.tsx", "<LeadThreadDetails"],
  ["../../../../web/src/components/sidebar/SidebarThreadRow.tsx", "<LeadThreadStatusLine"],
  ["../../../../web/src/components/sidebar/SidebarThreadRow.tsx", "useLeadRowProps(rowProps)"],
])("%s keeps %s", (file, hook) => {
  expect(readSource(file)).toContain(hook);
});
