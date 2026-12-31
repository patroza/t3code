import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { cardAnswerRunId } from "@t3tools/client-runtime/state/card-answer-box";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { isQueuedEditDraftKey, queuedEditDraftKey } from "../../state/queued-edit-draft-key";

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
  // Quick add: the box, its button above the thread list, and shares from other apps.
  ["../../Stack.tsx", "screen: LeadQuickAddScreen"],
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
  ["../../../../server/src/scheduledTasks/ScheduledTaskService.ts", "holdsCheckIn("],
  ["../../../../server/src/scheduledTasks/ScheduledTaskService.ts", "withCheckInRules("],
  ["../../Stack.tsx", "NeedsYou: createNativeStackScreen("],
  // Phone notifications: the switch, what keeps the servers in step, the tap and the sender.
  ["../../Stack.tsx", 'path: "needs-you"'],
  ["../../App.tsx", "installLeadPush()"],
  // "Answer manually": the message box of every client answers a card.
  ["../../state/queued-run-edit.ts", "withCardAnswerBoxes("],
  ["../../state/use-thread-composer-state.ts", "sendAnswerFromBox("],
  ["../../state/use-thread-composer-state.ts", "? composerDraftKey : null"],
  ["../threads/ThreadComposer.tsx", "useAnsweringComposer("],
  ["../../../../mobile-nitro/src/state/threadRun.ts", "withCardAnswerBoxes("],
  ["../../../../mobile-nitro/src/state/threadRun.ts", "return sendCardAnswerBox(ref)"],
  ["../../../../mobile-nitro/src/features/thread/Composer.tsx", "useAnsweringComposer("],
  ["../../../../mobile-nitro/src/features/thread/Composer.tsx", "voiceDraftKey("],
  ["../../../../mobile-nitro/src/features/thread/RequestCards.tsx", "<AnswerManually"],
  ["../../../../web/src/components/ChatView.tsx", "useCardAnswerBox("],
  // Answers inside a thread close at the press, and an approval that comes back says why.
  ["../../state/threads.ts", "withInstantAnswers("],
  ["../../../../mobile-nitro/src/state/threads.ts", "withInstantAnswers("],
  ["../../../../web/src/state/threads.ts", "withInstantAnswers("],
  ["../../../../web/src/components/chat/ChatComposer.tsx", "sendNeedsConnection"],
  ["../threads/PendingApprovalCard.tsx", "<ApprovalReason"],
  ["../../../../mobile-nitro/src/features/thread/RequestCards.tsx", "approvalReasonAtom("],
  ["../../../../web/src/components/chat/ComposerPendingApprovalActions.tsx", "<ApprovalReason"],
  // Card answers: sent after a restart, and dropped with their server.
  ["../../App.tsx", "installCardAnswers()"],
  ["../../../../mobile-nitro/src/App.tsx", "startCardAnswers()"],
  ["../../../../web/src/routes/__root.tsx", "<NeedsYouDialogHost />"],
  ["../../connection/environment-owned-data-cleanup.ts", "forgetCardAnswers)"],
  [
    "../../../../mobile-nitro/src/state/cardAnswers.ts",
    "clearWhenEnvironmentRemoved(forgetCardAnswers)",
  ],
  ["../../../../mobile-nitro/src/features/thread/RequestCards.tsx", "onAnswer(answers, drafts)"],
  ["../../../modules/t3-lead-push/expo-module.config.json", "T3LeadPushSubscriber"],
  ["../../../modules/t3-lead-push/expo-module.config.json", "T3LeadAnswerModule"],
  ["../agent-awareness/notificationPayload.ts", "isLeadAnswer("],
  ["../../../../server/src/server.ts", "LeadAnswerHttpFork.layer"],
  ["../settings/SettingsNotificationsRouteScreen.tsx", "<LeadPushSettings />"],
  ["../agent-awareness/notificationPayload.ts", "leadPushPath("],
  ["../../../../server/src/server.ts", "LeadPushFork.layer"],
  // Computer notifications: what shows them, their switch, and no second one beside them.
  ["../../../../web/src/appInit.tsx", "startLeadNotify("],
  ["../../../../web/src/components/settings/SettingsPanels.tsx", "<LeadNotifySettings />"],
  ["../../../../web/src/components/ThreadNotificationCoordinator.tsx", "isLeadNotified("],
  ["../project-shortcuts/ProjectShortcuts.tsx", "<NeedsYouChip"],
  ["./NeedsYouChip.tsx", 'testID="needs-you"'],
  // The overview below what needs the user, on every client.
  ["./NeedsYouScreen.tsx", "<OverviewGroups"],
  ["../../../../mobile-nitro/src/features/lead-threads/NeedsYouScreen.tsx", "<OverviewGroups"],
  ["../../../../web/src/components/lead/NeedsYou.tsx", "<OverviewGroups"],
  ["./LeadThreadDock.tsx", "<PlaceHeading"],
  ["./NeedsYouScreen.tsx", "onShowPlace={showPlace}"],
  ["../threads/ChildThreadApprovals.tsx", "heading={leadHeading(entry)}"],
  ["./LeadThreadDock.tsx", "<PlaceJump"],
  ["../threads/ThreadFeed.tsx", "roomAbove("],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "roomAbove("],
  ["../../../../web/src/components/chat/AssistantCitationSource.tsx", "roomAbove("],
  ["../../../../web/src/components/chat/citationProcedure.ts", "openCardText("],
  ["../threads/ThreadFeed.tsx", "<PlaceMark"],
  ["../../../../mobile-nitro/src/features/lead-threads/LeadThreadDock.tsx", "<PlaceHeading"],
  [
    "../../../../mobile-nitro/src/features/lead-threads/NeedsYouScreen.tsx",
    "onShowPlace={showPlace}",
  ],
  [
    "../../../../mobile-nitro/src/features/thread/ChildThreadApprovals.tsx",
    "heading={leadHeading(entry)}",
  ],
  ["../../../../web/src/components/chat/ChildThreadApprovals.tsx", "heading={headingOf?.(entry)}"],
  ["../../../../web/src/components/ChatView.tsx", "headingOf={leadApprovalHeading}"],
  ["../../../../mobile-nitro/src/features/lead-threads/LeadThreadDock.tsx", "<PlaceJump"],
  ["../../../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "<PlaceMark"],
  ["../../../../web/src/components/lead/LeadThreadQuestions.tsx", "<QuestionPlaceJump"],
  ["./NeedsYouScreen.tsx", "<WaitingSince since={since} />"],
  [
    "../../../../mobile-nitro/src/features/lead-threads/NeedsYouScreen.tsx",
    "<WaitingSince since={since} />",
  ],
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

it("keeps the draft of a card's answer over a restart, unlike the edit of a queued message", () => {
  const thread = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  const answer = cardAnswerRunId({ thread, requestId: "ask", questionId: "q" });
  expect(isQueuedEditDraftKey(queuedEditDraftKey("env:lead", answer))).toBe(false);
  expect(isQueuedEditDraftKey(queuedEditDraftKey("env:lead", "run"))).toBe(true);
});
