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
  ["../threads/ThreadHeader.tsx", "useLeadTitleMenu("],
  ["../threads/NewTaskDraftScreen.tsx", "{newLeadThreadButton}"],
  ["../../../../mobile-nitro/src/features/newChat/NewChatScreen.tsx", "{newLeadThreadButton}"],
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
  ["../../../../server/src/scheduledTasks/ScheduledTaskService.ts", "holdsCheckIn("],
  ["../../../../server/src/scheduledTasks/ScheduledTaskService.ts", "withCheckInRules("],
  ["../../Stack.tsx", "NeedsYou: createNativeStackScreen("],
  // Phone notifications: the switch, what keeps the servers in step, the tap and the sender.
  ["../../Stack.tsx", 'path: "needs-you"'],
  ["../../App.tsx", "installLeadPush()"],
  ["../settings/SettingsNotificationsRouteScreen.tsx", "<LeadPushSettings />"],
  ["../agent-awareness/notificationPayload.ts", "leadPushPath("],
  ["../../../../server/src/server.ts", "LeadPushFork.layer"],
  // Computer notifications: what shows them, their switch, and no second one beside them.
  ["../../../../web/src/appInit.tsx", "startLeadNotify("],
  ["../../../../web/src/components/settings/SettingsPanels.tsx", "<LeadNotifySettings />"],
  ["../../../../web/src/components/ThreadNotificationCoordinator.tsx", "isLeadNotified("],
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
  ["./LeadThreadDock.tsx", "<LeadCheckIns"],
  ["../../../../mobile-nitro/src/features/lead-threads/LeadThreadDock.tsx", "<LeadCheckIns"],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "useLeadTurnItems("],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "<LeadThreadDock"],
  [
    "../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx",
    "titleMenu = useLeadTitleMenu(",
  ],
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
