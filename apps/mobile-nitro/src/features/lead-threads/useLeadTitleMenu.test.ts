// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test guards the fork surface against upstream merges
import type { LeadThreadActions } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-i18n";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const calls = vi.hoisted(() => ({
  catchUp: vi.fn(),
  run: vi.fn(),
  chooseOption: vi.fn(async (..._args: unknown[]) => 1),
  copyText: vi.fn(),
  pinThread: vi.fn(async () => true),
  renameThread: vi.fn(async () => {}),
  archiveThread: vi.fn(async () => true),
  confirmDeleteThread: vi.fn(async () => true),
  goBack: vi.fn(),
  push: vi.fn(),
  canMove: false,
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: (value: unknown) => value }));
vi.mock("nitro-ui-navigation", () => ({
  useNavigation: () => ({ canGoBack: () => true, goBack: calls.goBack, push: calls.push }),
}));
vi.mock("../../i18n/messages.ts", () => ({ useMessages: () => mSource }));
vi.mock("../../navigation/splitView.ts", () => ({
  selectSplitDetail: vi.fn(),
  useSplitRole: () => null,
}));
vi.mock("../../state/newChat.ts", () => ({ beginNewChat: vi.fn(), updateNewChat: vi.fn() }));
vi.mock("../../state/peerLinks.ts", () => ({ useCanMoveThreads: () => calls.canMove }));
vi.mock("../../state/movesWhileWorkingFork.ts", () => ({
  useOpenThreadMovesWhileWorking: () => false,
}));
vi.mock("../../state/registry.ts", () => ({ appAtomRegistry: { get: vi.fn() } }));
vi.mock("../../state/server.ts", () => ({
  serverEnvironment: {
    configValueAtom: () => ({
      settings: {},
      environment: { capabilities: {} },
    }),
  },
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../state/threadList.ts", () => ({
  useNowAfter: () => Date.parse("2026-01-01T00:00:00.000Z"),
  useThreadListNow: () => "2026-01-01T00:00:00.000Z",
}));
vi.mock("../../state/threads.ts", () => ({
  environmentThreadShells: {
    listedThreadGroupsAtom: [],
    threadShellAtom: () => null,
  },
  projectAtomOrNone: () => ({ workspaceRoot: "/shop", isScratch: false }),
}));
vi.mock("../../ui/uikit.ts", () => ({
  alert: vi.fn(),
  chooseOption: calls.chooseOption,
  copyText: calls.copyText,
}));
vi.mock("../home/threadGroupActions.ts", () => ({
  addThreadToNewGroup: vi.fn(),
  joinThreadGroup: vi.fn(),
  removeThreadFromGroup: vi.fn(),
}));
vi.mock("../home/threadListActions.ts", () => ({
  pinThread: calls.pinThread,
  renameThread: calls.renameThread,
  archiveThread: calls.archiveThread,
  confirmDeleteThread: calls.confirmDeleteThread,
}));
vi.mock("../thread/ThreadGuestShareScreen.tsx", () => ({ useCanShareWithGuest: () => false }));
vi.mock("../thread/useThreadWorkspace.ts", () => ({ useCanMoveThreadWorkspace: () => false }));
vi.mock("./leadThreadMenu.ts", () => ({ leadThreadMenu: { run: calls.run } }));
vi.mock("./useLeadCatchUp.ts", () => ({ useLeadCatchUp: () => ({ catchUp: calls.catchUp }) }));
vi.mock("../../state/leadThreads.ts", () => ({
  leadThreads: {
    enabledAtom: () => true,
    isLeadAtom: () => true,
    actionsAtom: (): LeadThreadActions => ({
      toggle: "stop",
      leads: [],
      canTakeOut: false,
      startsFresh: false,
      savesStartsFresh: false,
      checkIns: [
        { id: "off", label: "Off", everyMs: null, current: true },
        { id: "hourly", label: "Every hour", everyMs: 3_600_000, current: false },
      ],
    }),
  },
}));

import { useLeadTitleMenu } from "./useLeadTitleMenu.ts";

beforeEach(() => {
  vi.clearAllMocks();
  calls.canMove = false;
});

const ref = { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make("lead") };
const shell = {
  environmentId: ref.environmentId,
  id: ref.threadId,
  projectId: ProjectId.make("shop"),
  title: "Shop lead",
  branch: "main",
  worktreePath: "/shop",
  archivedAt: null,
  pinnedAt: null,
  settledOverride: null,
  autoSettleDisabledAt: null,
  snoozedUntil: null,
  titleRegeneration: null,
  lineage: { relationshipToParent: null, parentThreadId: null },
  source: { lineage: { relationshipToParent: null }, creationSource: "mobile" },
  runtime: { status: "idle", activeTurnId: null },
  handoff: null,
} as unknown as EnvironmentThreadShell;

it.each(["pending", "departing"])("opens a family's progress while it is %s", async (state) => {
  calls.canMove = true;
  const handoff = { state, family: "move" } as unknown as EnvironmentThreadShell["handoff"];
  const menu = useLeadTitleMenu(ref, { ...shell, handoff }, undefined)!;
  await menu.onSelect("continue-elsewhere");
  expect(calls.push).toHaveBeenCalledWith("ThreadHandoff", ref);
});

it("builds the full open-thread menu with unique icons, copy sheet, lead choices, and back navigation on archive/delete", async () => {
  const menu = useLeadTitleMenu(ref, shell, undefined)!;
  expect(menu.items.map(({ title }) => title)).toEqual([
    "Catch me up",
    "Pin",
    "Snooze until",
    "Settle",
    "Rename",
    "Copy",
    "Organize",
    "Archive",
    "Delete",
  ]);
  const icons = menu.items.map(({ systemImage }) => systemImage);
  expect(new Set(icons).size).toBe(icons.length);
  expect(menu.items.at(-1)?.destructive).toBe(true);

  await menu.onSelect("pin");
  expect(calls.pinThread).toHaveBeenCalledWith(shell);
  await menu.onSelect("rename");
  expect(calls.renameThread).toHaveBeenCalledWith(shell);
  await menu.onSelect("lead-catch-me-up");
  expect(calls.catchUp).toHaveBeenCalledWith(ref);

  calls.chooseOption.mockResolvedValueOnce(1);
  await menu.onSelect("copy");
  expect(calls.chooseOption.mock.calls[0]![1]).toEqual([
    { title: "Copy thread", selected: false },
    { title: "Copy thread ID", selected: false },
    { title: "Branch", selected: false },
    { title: "Path", selected: false },
  ]);
  expect(calls.copyText).toHaveBeenCalledWith("lead");

  // Organize -> Check-ins (index 4) -> Every hour (index 1)
  calls.chooseOption.mockResolvedValueOnce(4).mockResolvedValueOnce(1);
  await menu.onSelect("organize-menu");
  expect(calls.run).toHaveBeenLastCalledWith(ref, "lead:check-ins:hourly", mSource);

  await menu.onSelect("archive");
  expect(calls.archiveThread).toHaveBeenCalledWith(shell);
  expect(calls.goBack).toHaveBeenCalledTimes(1);

  await menu.onSelect("delete");
  expect(calls.confirmDeleteThread).toHaveBeenCalledWith(shell);
  expect(calls.goBack).toHaveBeenCalledTimes(2);
});
