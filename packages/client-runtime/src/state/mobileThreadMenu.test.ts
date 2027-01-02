import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { leadMenuEntries } from "./leadThreadMenu.ts";
import type { LeadThreadActions } from "./leadThreads.ts";
import {
  buildMobileThreadTitleMenu,
  collectMobileThreadMenuIds,
  MOBILE_LIST_ONLY_ACTION_IDS,
  type MobileThreadMenuInput,
} from "./mobileThreadMenu.ts";
import type { EnvironmentThreadShell } from "./shell.ts";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("proj-1");
const threadId = ThreadId.make("thread-1");
const now = "2026-06-01T12:00:00.000Z";

function makeThread(overrides: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return {
    environmentId,
    id: threadId,
    projectId,
    title: "Ship menu parity",
    branch: "feat/menu",
    worktreePath: "/repo/wt",
    archivedAt: null,
    pinnedAt: null,
    settledOverride: null,
    autoSettleDisabledAt: null,
    snoozedUntil: null,
    group: null,
    titleRegeneration: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    latestUserMessageAt: "2026-06-01T11:00:00.000Z",
    lastVisitedAt: "2026-06-01T11:00:00.000Z",
    latestRun: {
      runId: "run-1",
      status: "completed",
      completedAt: "2026-06-01T11:30:00.000Z",
    },
    runtime: { status: "idle", activeTurnId: null },
    lineage: { relationshipToParent: null, parentThreadId: null, sideChat: false },
    source: { lineage: { relationshipToParent: null }, creationSource: "mobile" },
    handoff: null,
    updatedAt: "2026-06-01T11:30:00.000Z",
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

const fullLeadActions: LeadThreadActions = {
  toggle: "stop",
  leads: [{ ref: { environmentId, threadId: ThreadId.make("lead-2") }, title: "Release" }],
  canTakeOut: true,
  startsFresh: false,
  savesStartsFresh: false,
  checkIns: [
    { id: "off", label: "Off", everyMs: null, current: false },
    { id: "hourly", label: "Every hour", everyMs: 3_600_000, current: true },
  ],
};

const groups: ReadonlyArray<ThreadGroup> = [
  { id: "grp-1", name: "Launch" },
  { id: "grp-2", name: "Bugs" },
];

function makeInput(overrides: Partial<MobileThreadMenuInput> = {}): MobileThreadMenuInput {
  return {
    thread: makeThread(),
    now,
    canOperate: true,
    operateDenied: false,
    serverConfigLoaded: true,
    snoozePresets: undefined,
    autoSettleOptOutSupported: true,
    canShareWithGuest: true,
    canMoveWorkspace: true,
    canContinueElsewhere: true,
    movesWhileWorking: false,
    canTurnIntoProject: true,
    canGroupThreads: true,
    threadGroups: groups,
    workspacePath: "/repo/wt",
    isLead: true,
    leadActions: fullLeadActions,
    ...overrides,
  };
}

describe("buildMobileThreadTitleMenu", () => {
  it("keeps frequent actions on top level, rare ones in Organize/Hand off, and destructive last", () => {
    const sections = buildMobileThreadTitleMenu(makeInput(), mSource);
    expect(sections.map((s) => s.group)).toEqual(["triage", "edit", "organize", "danger"]);

    expect(sections[0]!.items.map((i) => i.id)).toEqual([
      "lead-catch-me-up",
      "pin",
      "snooze",
      "settle",
      "mark-unread",
    ]);

    const editItems = sections[1]!.items;
    expect(editItems.map((i) => i.id)).toEqual(["rename", "copy"]);
    const copy = editItems.find((i) => i.id === "copy")!;
    expect(copy.children?.map((c) => c.id)).toEqual([
      "copy-thread",
      "copy-thread-id",
      "copy-branch",
      "copy-path",
    ]);

    const organizeSection = sections[2]!.items;
    expect(organizeSection.map((i) => i.id)).toEqual(["organize-menu", "hand-off-menu"]);
    const organize = organizeSection[0]!;
    expect(organize.children?.map((c) => c.id)).toEqual([
      "group-menu",
      "move-workspace",
      "turn-into-project",
      "new-thread-on-branch",
      "regenerate-title",
      "auto-settle",
      "lead:toggle",
      "lead:fresh-start",
      "lead:check-ins",
      "lead:put-under",
      "lead:take-out",
    ]);

    const danger = sections.at(-1)!.items;
    expect(danger.map((i) => i.id)).toEqual(["archive", "delete"]);
    expect(danger[1]!.destructive).toBe(true);
  });

  it("gives every top-level action, every Organize entry, and every lead entry a unique icon", () => {
    const sections = buildMobileThreadTitleMenu(makeInput(), mSource);
    const topIcons = sections.flatMap((s) => s.items.map((i) => i.icon));
    expect(new Set(topIcons).size).toBe(topIcons.length);

    const organizeChildren = sections.find((s) => s.group === "organize")?.items[0]?.children ?? [];
    const organizeIcons = organizeChildren.map((i) => i.icon);
    expect(new Set(organizeIcons).size).toBe(organizeIcons.length);

    const leadIcons = leadMenuEntries(fullLeadActions, mSource).map((e) => e.image);
    expect(new Set(leadIcons).size).toBe(leadIcons.length);
  });

  it("covers every non-list-only thread row menu action across thread states", () => {
    // Every action offered by mobile and mobile-nitro thread row menus across active, pinned,
    // settled, snoozed, and grouped states. Adding a new row-menu action requires adding it to the
    // shared open-thread menu or explicitly classifying it in MOBILE_LIST_ONLY_ACTION_IDS.
    const rowMenuActions = [
      "select",
      "arrange",
      "move-up",
      "move-down",
      "pin",
      "unpin",
      "settle",
      "unsettle",
      "snooze",
      "snooze:custom",
      "unsnooze",
      "mark-unread",
      "rename",
      "regenerate-title",
      "copy-thread",
      "copy-thread-id",
      "group:new",
      "group:remove",
      "move-workspace",
      "turn-into-project",
      "new-thread-on-branch",
      "auto-settle",
      "auto-settle:enabled",
      "auto-settle:disabled",
      "continue-elsewhere",
      "share-guest",
      "archive",
      "delete",
      "lead:toggle",
      "lead:fresh-start",
      "lead:check-ins",
      "lead:put-under",
      "lead:take-out",
    ] as const;

    const states: ReadonlyArray<MobileThreadMenuInput> = [
      makeInput(),
      makeInput({
        thread: makeThread({
          pinnedAt: "2026-06-01T10:00:00.000Z",
          settledOverride: "settled",
          group: groups[0]!,
        }),
      }),
      makeInput({
        thread: makeThread({
          snoozedUntil: "2026-06-02T12:00:00.000Z",
        }),
      }),
    ];

    const covered = new Set<string>();
    for (const state of states) {
      for (const id of collectMobileThreadMenuIds(buildMobileThreadTitleMenu(state, mSource))) {
        covered.add(id);
      }
    }

    const listOnly = new Set<string>(MOBILE_LIST_ONLY_ACTION_IDS);
    const missing = rowMenuActions.filter((id) => !listOnly.has(id) && !covered.has(id));
    expect(missing).toEqual([]);
  });

  it("keeps read-only actions (copy, mark unread, guest share) when operate scope is denied", () => {
    const sections = buildMobileThreadTitleMenu(
      makeInput({ canOperate: false, operateDenied: true }),
      mSource,
    );
    const ids = collectMobileThreadMenuIds(sections);
    expect(ids.has("copy")).toBe(true);
    expect(ids.has("copy-thread")).toBe(true);
    expect(ids.has("copy-thread-id")).toBe(true);
    expect(ids.has("copy-branch")).toBe(true);
    expect(ids.has("copy-path")).toBe(true);
    expect(ids.has("mark-unread")).toBe(true);
    expect(ids.has("share-guest")).toBe(true);

    expect(ids.has("rename")).toBe(false);
    expect(ids.has("pin")).toBe(false);
    expect(ids.has("settle")).toBe(false);
    expect(ids.has("archive")).toBe(false);
    expect(ids.has("delete")).toBe(false);
    expect(ids.has("lead:toggle")).toBe(false);
  });

  it.each([
    { thread: "a single thread", movesWhileWorking: false },
    { thread: "a lead", movesWhileWorking: true },
  ])("while $thread is running, only a move that waits is on offer", ({ movesWhileWorking }) => {
    const sections = buildMobileThreadTitleMenu(
      makeInput({
        movesWhileWorking,
        thread: makeThread({ runtime: { status: "running", activeTurnId: "turn-1" } as never }),
      }),
      mSource,
    );
    const flatten = (entries: ReadonlyArray<(typeof sections)[number]["items"][number]>) => {
      const result: Array<(typeof sections)[number]["items"][number]> = [];
      const walk = (list: ReadonlyArray<(typeof sections)[number]["items"][number]>) => {
        for (const item of list) {
          result.push(item);
          if (item.children) walk(item.children);
        }
      };
      walk(entries);
      return result;
    };
    const flat = sections.flatMap((s) => flatten(s.items));
    const byId = new Map(flat.map((i) => [i.id, i]));
    expect(byId.get("archive")?.disabled).toBe(true);
    expect(byId.get("move-workspace")?.disabled).toBe(true);
    expect(byId.get("turn-into-project")?.disabled).toBe(true);
    expect(byId.get("continue-elsewhere")).toBeDefined();
    expect(byId.get("continue-elsewhere")?.disabled).toBe(movesWhileWorking ? undefined : true);
  });
});
