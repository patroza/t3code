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
  ["../threads/ThreadDetailScreen.tsx", "usePillInputs("],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "usePillInputs("],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "useShowsAgents("],
  ["../threads/ThreadRouteScreen.tsx", "useLeadThreadMenuItems("],
  // Quick add: the box, its button above the thread list, and shares from other apps.
  ["../../App.tsx", "<LeadQuickAddHost />"],
  ["../sharing/IncomingShareProvider.tsx", "offerShareToLead("],
  ["../project-shortcuts/ProjectShortcuts.tsx", "<LeadQuickAddButton />"],
  ["../../../../mobile-nitro/src/App.tsx", "startLeadQuickAdd()"],
  ["../../../../mobile-nitro/src/features/sharing/incomingShareRuntime.ts", "offerShareToLead("],
  [
    "../../../../mobile-nitro/src/features/project-shortcuts/useProjectShortcutChips.ts",
    "useLeadQuickAddChip()",
  ],
  ["../../../../web/src/routes/__root.tsx", "<LeadQuickAddHost />"],
  ["../home/HomeScreen.tsx", "leadPlacements: useLeadPlacements()"],
  ["../threads/ThreadNavigationSidebar.tsx", "leadPlacements: useLeadPlacements()"],
  ["../../../../mobile-nitro/src/features/home/HomeScreen.tsx", "useLeadInbox("],
  ["../../../../web/src/components/Sidebar.tsx", "withLeadPlacements("],
  ["../../../../server/src/server.ts", "LeadThreadReturnFork.layer"],
  ["../threads/thread-list-items.tsx", "leadThread={thread}"],
  ["../threads/thread-list-items.tsx", "useLeadRowLayout("],
  ["../threads/thread-list-items.tsx", "leadRowItem("],
  ["../threads/thread-list-items.tsx", "useLeadRowLabel("],
  ["../threads/thread-list-items.tsx", "<LeadRowMenu"],
  ["../home/HomeScreen.tsx", "<ThreadListRow"],
  ["../threads/ThreadNavigationSidebar.tsx", "<ThreadListRow"],
  ["../../../../mobile-nitro/src/features/home/ThreadListRow.tsx", "withLeadRowMenu("],
  ["../../../../mobile-nitro/src/features/home/ThreadListRow.tsx", "runLeadRowMenu("],
  ["../../../../server/src/server.ts", "LeadFreshStartFork.layer"],
  ["../../../../server/src/server.ts", "LeadReportsWorkerFork.layer"],
  ["../../Stack.tsx", "NeedsYou: createNativeStackScreen("],
  ["../project-shortcuts/ProjectShortcuts.tsx", "<NeedsYouChip"],
  ["./NeedsYouChip.tsx", 'testID="needs-you"'],
  ["../../../../mobile-nitro/src/navigation/detailScreens.tsx", "component={NeedsYouScreen}"],
  [
    "../../../../mobile-nitro/src/features/project-shortcuts/useProjectShortcutChips.ts",
    'id: "needs-you"',
  ],
  ["../../../../web/src/routes/__root.tsx", "<NeedsYouDialogHost />"],
  ["../../../../web/src/components/sidebar/SidebarProjectShortcuts.tsx", "<NeedsYouButton />"],
  ["../../../../web/src/components/lead/NeedsYou.tsx", 'data-testid="needs-you"'],
  ["./LeadThreadDock.tsx", "<LeadBrief"],
  ["../../../../mobile-nitro/src/features/lead-threads/LeadThreadDock.tsx", "<LeadBrief"],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "useLeadTurnItems("],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "<LeadThreadDock"],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "useLeadThreadMenuItems("],
  ["../../../../mobile-nitro/src/features/home/ThreadListRow.tsx", "leadThread={thread}"],
  ["../../../../mobile-nitro/src/features/home/ThreadListRow.tsx", "usesCustomLayout || isLead"],
  ["../../../../mobile-nitro/src/features/home/ThreadRowLines.tsx", "useLeadRowLayout("],
  ["../../../../mobile-nitro/src/features/home/ThreadRowLines.tsx", "leadRowItem("],
  ["./leadRow.tsx", 'testID="lead-project-stack"'],
  ["../../../../web/src/components/lead/LeadRow.tsx", 'data-testid="lead-project-stack"'],
  ["../../../../mobile-nitro/src/i18n/messages.ts", "withForkTranslations("],
  ["../../../../web/src/components/ChatView.tsx", "<HiddenLeadWork"],
  ["../../../../web/src/components/ChatView.tsx", "<LeadThreadQuestions"],
  ["../../../../web/src/components/CommandPalette.tsx", "useLeadPaletteItems("],
  ["../../../../web/src/components/chat/ThreadTimeline.tsx", "useLeadTimeline("],
  ["../../../../web/src/components/chat/ThreadDetailsCard.tsx", "<LeadThreadDetails"],
  ["../../../../web/src/components/sidebar/SidebarThreadRow.tsx", "leadRowItem(token, thread)"],
  ["../../../../web/src/components/sidebar/SidebarThreadRow.tsx", "useLeadRowProps(rowProps)"],
])("%s keeps %s", (file, hook) => {
  expect(readSource(file)).toContain(hook);
});
