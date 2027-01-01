/** Guard fork surfaces whose hooks in upstream files can drop out in a merge while helper tests stay green. */
// oxlint-disable effecttsgo/node-builtin-import -- existence contract reads source text on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

const root = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

function readSrc(relativePath: string): string {
  return NodeFS.readFileSync(NodePath.join(root, relativePath), "utf8");
}

// Each entry names a fork hook (fork-owned text) and the file that must keep it.
const identityHooks: ReadonlyArray<readonly [file: string, hook: string]> = [
  ["routes/__root.tsx", "<IdentityClaimGate />"],
  ["components/Sidebar.tsx", "useOwnedThreads(useQuietThreadShells(isSearchingThreads))"],
  ["components/sidebar/SidebarThreadHeader.tsx", "<SidebarOwnershipFilter />"],
  ["components/sidebar/SidebarThreadRow.tsx", "<SidebarThreadIdentityMark thread={thread} />"],
  ["components/chat/TimelineUserMessageRow.tsx", "<MessageSenderCaption message={row.message} />"],
  ["components/chat/MessagesTimeline.tsx", "messageSender,"],
  ["components/ChatView.tsx", "messageSender={messageSender}"],
  ["components/settings/AccessClientsSettings.tsx", "<McpClientPlaceIdentity place={place} />"],
];

describe("fork identity surfaces", () => {
  it.each(identityHooks)("%s keeps %s", (file, hook) => {
    expect(readSrc(file)).toContain(hook);
  });

  it("keeps the identity controls addressable", () => {
    expect(readSrc("components/identity/IdentityClaimGate.tsx")).toContain(
      'data-testid="identity-claim-gate"',
    );
    expect(readSrc("components/identity/ParticipantStack.tsx")).toContain(
      'data-testid="participant-stack"',
    );
    expect(readSrc("components/sidebar/SidebarOwnershipFilter.tsx")).toContain(
      'data-testid="sidebar-ownership-filter"',
    );
    expect(readSrc("components/chat/MessageSenderCaption.tsx")).toContain(
      'data-testid="message-sender-caption"',
    );
    expect(readSrc("components/settings/McpClientIdentityControl.tsx")).toContain(
      'data-testid="mcp-client-identity"',
    );
  });
});

// Every place that moves a thread opens one dialog per client, which hands a family to these.
describe("moving a thread together with those under it", () => {
  it.each([
    ["components/chat/ThreadHandoffDialog.tsx", "<FamilyMoveDialog {...props} />"],
    ["components/sidebar/SidebarThreadRow.tsx", "movedStatus(thread, status, gt)"],
    ["../../mobile/src/features/threads/thread-list-items.tsx", "movedRowStatus(thread, status)"],
    ["../../mobile-nitro/src/features/home/ThreadListRow.tsx", "movedEntry(thread, status)"],
    ["components/sidebar/SidebarThreadRow.tsx", "<MovedLine label={movedTo}"],
    ["components/recentThreads/RecentThreadSwitcher.tsx", "<MovedLine label={movedTo}"],
    ["../../mobile/src/features/threads/thread-list-items.tsx", "<MovedLine label={movedTo}"],
    ["../../mobile-nitro/src/features/home/ThreadRowLines.tsx", "<MovedLine label={movedTo}"],
    ["components/chat/FamilyMoveDialog.tsx", "session.cut("],
    ["../../mobile/src/features/threads/FamilyMoveSheet.tsx", "session.cut("],
    ["../../mobile-nitro/src/features/thread/FamilyMovePage.tsx", "session.cut("],
    ["components/chat/ThreadHandoffBanner.tsx", "<ShowFamilyMove threadRef="],
    ["components/chat/HandoffRequestCard.tsx", "<MoveWithThreads"],
    ["../../mobile/src/features/threads/ThreadHandoffSheet.tsx", "<FamilyMoveSheet threadRef="],
    ["../../mobile/src/features/threads/ThreadHandoffCard.tsx", "<ShowFamilyMove threadRef="],
    ["../../mobile/src/features/threads/HandoffRequestCard.tsx", "<MoveWithThreads"],
    ["../../mobile-nitro/src/features/thread/ThreadHandoffSheet.tsx", "<FamilyMovePage"],
    ["../../mobile-nitro/src/features/thread/ThreadHandoffCard.tsx", "<ShowFamilyMove threadRef="],
    ["../../mobile-nitro/src/features/thread/HandoffRequestCard.tsx", "<MoveWithThreads"],
    // A lead at work can be moved from here too.
    [
      "components/CommandPaletteThreadActions.tsx",
      "movesWhileWorking: openThreadMovesWhileWorking",
    ],
    ["components/sidebar/SidebarHostPressureWarning.tsx", "useFamilyCanMoveNow(thread)"],
    ["../../mobile/src/features/home/HostPressurePill.tsx", "useFamilyCanMoveNow(thread)"],
    ["../../mobile/src/features/threads/thread-list-items.tsx", "&& !movesWhileWorking"],
    ["../../mobile/src/features/keyboard/CommandPalette.tsx", "movesWhileWorking ||"],
    ["../../mobile-nitro/src/features/home/HostPressurePill.tsx", "useFamilyCanMoveNow(thread)"],
    ["../../mobile-nitro/src/features/home/ThreadListRow.tsx", "&& !input.movesWhileWorking"],
    ["../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "&& !movesWhileWorking"],
    // And its progress stays within reach.
    ["../../mobile/src/features/threads/thread-list-items.tsx", "familyIsMoving(thread.handoff)"],
    ["../../mobile/src/features/keyboard/CommandPalette.tsx", "familyIsMoving("],
    ["../../mobile-nitro/src/features/home/ThreadListRow.tsx", "familyIsMoving(thread.handoff)"],
    ["../../mobile-nitro/src/features/thread/ThreadScreen.tsx", "familyIsMoving(shell.handoff)"],
    ["../../mobile-nitro/src/navigation/detailScreens.tsx", "threadHandoffSheet(route.params)"],
  ])("%s keeps %s", (file, hook) => {
    expect(readSrc(file)).toContain(hook);
  });
});

// Goes with the fork's outbox once pingdotgg/t3code#59089 or its successor replaces it.
describe("fork message outbox", () => {
  it.each([
    ["components/chat/useComposerSend.ts", "outbox.take("],
    ["components/chat/useComposerSend.ts", "outbox.keepLostTurn("],
    ["components/ChatView.tsx", "footer={footerWithOutbox}"],
    ["components/chat/ChatComposer.tsx", "isSendBusy={isSendBusy && !outboxAccepts}"],
    ["connection/platform.ts", "discardWebThreadOutboxEnvironment(environmentId)"],
    ["state/threadOutboxNoticesFork.ts", "forgetCardAnswers(environmentId)"],
    ["routes/__root.tsx", "<ThreadOutboxDeliveryCoordinator />"],
    ["components/chat/ThreadOutboxMessagesFork.tsx", 'data-testid="thread-outbox"'],
  ])("%s keeps %s", (file, hook) => {
    expect(readSrc(file)).toContain(hook);
  });
});

// Threads the user put under a lead follow it only while an app does this.
it.each(["appInit.tsx", "../../mobile/src/App.tsx", "../../mobile-nitro/src/App.tsx"])(
  "%s lets threads follow their lead",
  (file) => {
    expect(readSrc(file)).toContain("leadThreads.startFollowing(appAtomRegistry)");
  },
);
