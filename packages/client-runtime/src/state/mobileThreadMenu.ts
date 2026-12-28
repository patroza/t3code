/**
 * Fork: single shared definition of the open-thread title menu for both mobile apps
 * (`apps/mobile` and `apps/mobile-nitro`). Keeps every non-list-only thread action in one place so
 * the open-thread menu cannot drift behind the thread-list row menu.
 */
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { type M, mSource, msg } from "gt-i18n";

import { leadMenuEntries, type LeadMenuId } from "./leadThreadMenu.ts";
import type { LeadThreadActions } from "./leadThreads.ts";
import { threadRuntimeCanArchive } from "./models.ts";
import type { EnvironmentThreadShell } from "./shell.ts";
import { threadTitleActions, threadTitleSnoozes } from "./threadListLayout.ts";
import { canMarkThreadUnread } from "./threadSelection.ts";

/** Actions that belong only to the thread list (multi-select and row ordering). */
export const MOBILE_LIST_ONLY_ACTION_IDS = ["select", "arrange", "move-up", "move-down"] as const;

export type MobileThreadMenuGroup = "triage" | "edit" | "lead" | "organize" | "danger";

export type MobileThreadMenuActionId =
  | "lead-catch-me-up"
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "unsnooze"
  | "snooze"
  | `snooze:${string}`
  | "snooze:custom"
  | "mark-unread"
  | "rename"
  | "regenerate-title"
  | "copy"
  | "copy-thread"
  | "copy-thread-id"
  | "copy-branch"
  | "copy-path"
  | LeadMenuId
  | "group-menu"
  | "group:new"
  | "group:remove"
  | `group:join:${string}`
  | "organize-menu"
  | "move-workspace"
  | "turn-into-project"
  | "new-thread-on-branch"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "hand-off-menu"
  | "continue-elsewhere"
  | "share-guest"
  | "archive"
  | "delete";

export interface MobileThreadMenuEntry {
  readonly id: MobileThreadMenuActionId;
  readonly title: string;
  readonly subtitle?: string;
  readonly icon: string;
  readonly group: MobileThreadMenuGroup;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  readonly state?: "on" | "off";
  readonly pickSnooze?: () => string | undefined;
  readonly children?: ReadonlyArray<MobileThreadMenuEntry>;
}

export interface MobileThreadMenuSection {
  readonly group: MobileThreadMenuGroup;
  readonly items: ReadonlyArray<MobileThreadMenuEntry>;
}

export interface MobileThreadMenuInput {
  readonly thread: EnvironmentThreadShell;
  readonly now: string;
  readonly canOperate: boolean;
  readonly operateDenied: boolean;
  readonly serverConfigLoaded: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly autoSettleOptOutSupported: boolean;
  readonly canShareWithGuest: boolean;
  readonly canMoveWorkspace: boolean;
  readonly canContinueElsewhere: boolean;
  readonly canTurnIntoProject: boolean;
  readonly canGroupThreads: boolean;
  readonly threadGroups: ReadonlyArray<ThreadGroup>;
  readonly workspacePath: string | null;
  readonly isLead: boolean;
  readonly leadActions: LeadThreadActions | null;
}

function submenuOrSingle(
  parent: Omit<MobileThreadMenuEntry, "children">,
  children: ReadonlyArray<MobileThreadMenuEntry>,
): MobileThreadMenuEntry[] {
  if (children.length === 0) return [];
  if (children.length === 1) return [children[0]!];
  return [{ ...parent, children }];
}

/** Builds the open-thread title menu sections in display order: triage, edit/copy, lead, organize, danger. */
export function buildMobileThreadTitleMenu(
  input: MobileThreadMenuInput,
  resolve: M = mSource,
): ReadonlyArray<MobileThreadMenuSection> {
  const { thread, canOperate, operateDenied, serverConfigLoaded } = input;
  const isSubagent = thread.lineage.relationshipToParent === "subagent";
  const canArchive = threadRuntimeCanArchive(thread.runtime);
  const regenerating = thread.titleRegeneration != null;

  const triage: MobileThreadMenuEntry[] = [];
  if (input.isLead && canOperate && !isSubagent) {
    triage.push({
      id: "lead-catch-me-up",
      title: resolve(msg("Catch me up")),
      icon: "clock.arrow.circlepath",
      group: "triage",
    });
  }
  const titleActions =
    !operateDenied && serverConfigLoaded ? threadTitleActions(thread, input.now) : null;
  if (titleActions !== null) {
    if (canOperate) {
      triage.push(
        titleActions.pin === "pinThread"
          ? {
              id: "pin",
              title: resolve(msg({ context: "verb, thread action" })`Pin`),
              icon: "pin",
              group: "triage",
            }
          : {
              id: "unpin",
              title: resolve(msg({ context: "verb, thread action" })`Unpin`),
              icon: "pin.slash",
              group: "triage",
            },
      );
    }
    if (titleActions.snooze) {
      const choices = threadTitleSnoozes(
        DateTime.toDateUtc(DateTime.makeUnsafe(input.now)),
        input.snoozePresets ?? [],
        resolve,
      );
      triage.push({
        id: "snooze",
        title: resolve(msg("Snooze until")),
        icon: "clock",
        group: "triage",
        children: [
          ...choices.map((choice) => ({
            id: `snooze:${choice.id}` as const,
            title: choice.title,
            ...(choice.subtitle ? { subtitle: choice.subtitle } : {}),
            icon: "clock",
            group: "triage" as const,
            pickSnooze: choice.pick,
          })),
          {
            id: "snooze:custom",
            title: resolve(msg({ context: "custom snooze time" })`Custom…`),
            icon: "clock",
            group: "triage",
          },
        ],
      });
    }
    triage.push(
      titleActions.primary === "unsnoozeThread"
        ? {
            id: "unsnooze",
            title: resolve(msg("Wake thread")),
            icon: "alarm",
            group: "triage",
          }
        : titleActions.primary === "unsettleThread"
          ? {
              id: "unsettle",
              title: resolve(msg({ context: "verb, thread action" })`Un-settle`),
              icon: "arrow.uturn.backward",
              group: "triage",
            }
          : {
              id: "settle",
              title: resolve(msg({ context: "verb, thread action" })`Settle`),
              icon: "checkmark",
              group: "triage",
            },
    );
  }
  if (canMarkThreadUnread(thread)) {
    triage.push({
      id: "mark-unread",
      title: resolve(msg("Mark unread")),
      icon: "envelope.badge",
      group: "triage",
    });
  }

  const edit: MobileThreadMenuEntry[] = [];
  if (canOperate) {
    edit.push({
      id: "rename",
      title: resolve(msg({ context: "verb, thread action" })`Rename`),
      icon: "pencil",
      group: "edit",
    });
    if (serverConfigLoaded) {
      edit.push({
        id: "regenerate-title",
        title: regenerating ? resolve(msg("Regenerating…")) : resolve(msg("Regenerate title")),
        icon: "arrow.clockwise",
        group: "edit",
        ...(regenerating ? { disabled: true } : {}),
      });
    }
  }
  const copyChildren: MobileThreadMenuEntry[] = [
    {
      id: "copy-thread",
      title: resolve(msg("Copy thread")),
      icon: "text.bubble",
      group: "edit",
    },
    {
      id: "copy-thread-id",
      title: resolve(msg("Copy thread ID")),
      icon: "tag",
      group: "edit",
    },
    ...(thread.branch
      ? [
          {
            id: "copy-branch" as const,
            title: resolve(msg({ context: "copy the git branch name" })`Branch`),
            icon: "arrow.triangle.branch",
            group: "edit" as const,
          },
        ]
      : []),
    ...(input.workspacePath
      ? [
          {
            id: "copy-path" as const,
            title: resolve(msg({ context: "copy the file path" })`Path`),
            icon: "folder",
            group: "edit" as const,
          },
        ]
      : []),
  ];
  edit.push(
    ...submenuOrSingle(
      {
        id: "copy",
        title: resolve(msg({ context: "submenu of things to copy" })`Copy`),
        icon: "doc.on.doc",
        group: "edit",
      },
      copyChildren,
    ),
  );

  const lead: MobileThreadMenuEntry[] =
    canOperate && input.leadActions !== null && !isSubagent
      ? leadMenuEntries(input.leadActions, resolve).map(({ id, title, image, subactions }) => ({
          id,
          title,
          icon: image,
          group: "lead" as const,
          ...(subactions === undefined
            ? {}
            : {
                children: subactions.map((sub) => ({
                  id: sub.id,
                  title: sub.title,
                  icon: image,
                  group: "lead" as const,
                  ...(sub.state === undefined ? {} : { state: sub.state }),
                })),
              }),
        }))
      : [];

  const organize: MobileThreadMenuEntry[] = [];
  if (canOperate && input.canGroupThreads) {
    const joinable = input.threadGroups.filter((group) => group.id !== thread.group?.id);
    const grouped = thread.group != null;
    if (grouped) {
      organize.push({
        id: "group-menu",
        title: resolve(msg({ context: "submenu, a thread's group actions" })`Group`),
        icon: "list.bullet.indent",
        group: "organize",
        children: [
          ...joinable.map((group) => ({
            id: `group:join:${group.id}` as const,
            title: group.name,
            icon: "list.bullet.indent",
            group: "organize" as const,
          })),
          {
            id: "group:new",
            title: resolve(msg("New group…")),
            icon: "plus",
            group: "organize",
          },
          {
            id: "group:remove",
            title: resolve(msg("Remove from group")),
            icon: "minus",
            group: "organize",
          },
        ],
      });
    } else if (joinable.length > 0) {
      organize.push({
        id: "group-menu",
        title: resolve(msg({ context: "submenu, adds a thread to a thread group" })`Add to group`),
        icon: "list.bullet.indent",
        group: "organize",
        children: [
          ...joinable.map((group) => ({
            id: `group:join:${group.id}` as const,
            title: group.name,
            icon: "list.bullet.indent",
            group: "organize" as const,
          })),
          {
            id: "group:new",
            title: resolve(msg("New group…")),
            icon: "plus",
            group: "organize",
          },
        ],
      });
    } else {
      organize.push({
        id: "group:new",
        title: `${resolve(msg({ context: "submenu, adds a thread to a thread group" })`Add to group`)}…`,
        icon: "list.bullet.indent",
        group: "organize",
      });
    }
  }
  const organizeItems: MobileThreadMenuEntry[] = [
    ...(canOperate && input.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            title: resolve(msg("Move to project…")),
            icon: "folder",
            group: "organize" as const,
            ...(!canArchive ? { disabled: true } : {}),
          },
        ]
      : []),
    ...(canOperate && input.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            title: resolve(msg("Turn into project")),
            icon: "folder.badge.plus",
            group: "organize" as const,
            ...(!canArchive ? { disabled: true } : {}),
          },
        ]
      : []),
    ...(canOperate && thread.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            title: resolve(msg("New thread on branch")),
            icon: "plus.bubble",
            group: "organize" as const,
          },
        ]
      : []),
  ];
  organize.push(
    ...submenuOrSingle(
      {
        id: "organize-menu",
        title: resolve(
          msg({ context: "submenu of thread actions that move or arrange a thread" })`Organize`,
        ),
        icon: "slider.horizontal.3",
        group: "organize",
      },
      organizeItems,
    ),
  );
  if (canOperate && input.autoSettleOptOutSupported) {
    organize.push({
      id: "auto-settle",
      title: resolve(msg("Auto-settle behavior")),
      icon: "timer",
      group: "organize",
      children: [
        {
          id: "auto-settle:enabled",
          title: resolve(msg("Follow settings")),
          icon: "timer",
          group: "organize",
          state: thread.autoSettleDisabledAt == null ? "on" : "off",
        },
        {
          id: "auto-settle:disabled",
          title: resolve(msg({ context: "never auto-settle this thread" })`Never`),
          icon: "timer",
          group: "organize",
          state: thread.autoSettleDisabledAt != null ? "on" : "off",
        },
      ],
    });
  }
  const handOffItems: MobileThreadMenuEntry[] = [
    ...(canOperate && input.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            title: resolve(msg("Continue on another machine")),
            icon: "arrow.up.right",
            group: "organize" as const,
            ...(!canArchive ? { disabled: true } : {}),
          },
        ]
      : []),
    ...(input.canShareWithGuest
      ? [
          {
            id: "share-guest" as const,
            title: resolve(msg("Share with guest")),
            icon: "person.badge.plus",
            group: "organize" as const,
          },
        ]
      : []),
  ];
  organize.push(
    ...submenuOrSingle(
      {
        id: "hand-off-menu",
        title: resolve(
          msg({ context: "submenu for moving a thread to another machine or person" })`Hand off`,
        ),
        icon: "square.and.arrow.up",
        group: "organize",
      },
      handOffItems,
    ),
  );

  const danger: MobileThreadMenuEntry[] = [];
  if (canOperate) {
    if (thread.archivedAt === null) {
      danger.push({
        id: "archive",
        title: resolve(msg({ context: "verb, thread action" })`Archive`),
        icon: "archivebox",
        group: "danger",
        ...(!canArchive ? { disabled: true } : {}),
      });
    }
    danger.push({
      id: "delete",
      title: resolve(msg({ context: "verb, thread action" })`Delete`),
      icon: "trash",
      group: "danger",
      destructive: true,
    });
  }

  const sections: MobileThreadMenuSection[] = [
    { group: "triage", items: triage },
    { group: "edit", items: edit },
    { group: "lead", items: lead },
    { group: "organize", items: organize },
    { group: "danger", items: danger },
  ];
  return sections.filter((section) => section.items.length > 0);
}

/** Collects every action id in a menu tree (both parents and leaf children). */
export function collectMobileThreadMenuIds(
  sections: ReadonlyArray<MobileThreadMenuSection>,
): Set<string> {
  const ids = new Set<string>();
  const walk = (entries: ReadonlyArray<MobileThreadMenuEntry>) => {
    for (const entry of entries) {
      ids.add(entry.id);
      if (entry.children) walk(entry.children);
    }
  };
  for (const section of sections) walk(section.items);
  return ids;
}
