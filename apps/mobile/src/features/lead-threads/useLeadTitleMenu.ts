import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildMobileThreadTitleMenu,
  type MobileThreadMenuEntry,
  NO_LEAD_ACTIONS,
} from "@t3tools/client-runtime/state/lead-threads";
import { familyIsMoving } from "@t3tools/client-runtime/state/family-move";
import {
  threadCanChangeProject,
  threadCanStartHandoff,
} from "@t3tools/client-runtime/state/peerLinks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadTitleDeadline } from "@t3tools/client-runtime/state/thread-list";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Atom from "effect/reactivity/Atom";
import { msg, useGT, useMessages } from "gt-react-native";
import { Platform } from "react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { useNowAfter } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { uuidv4 } from "../../lib/uuid";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useOpenThreadMovesWhileWorking } from "../../state/movesWhileWorkingFork";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useCanMoveThreads } from "../../state/threadHandoff";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadListActions } from "../home/useThreadListActions";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  addThreadToNewGroup,
  joinThreadGroup,
  removeThreadFromGroup,
} from "../threads/threadGroupActions";
import { canTurnThreadIntoProject, turnThreadIntoProject } from "../threads/turnThreadIntoProject";
import { useCanShareWithGuest } from "../threads/useCanShareWithGuest";
import { useCanMoveThreadWorkspace } from "../threads/useThreadWorkspace";
import { useThreadListNow } from "../threads/use-thread-list-now";
import { leadThreadMenu } from "./leadThreadMenu";
import { useLeadCatchUp } from "./useLeadCatchUp";

const DISABLED = Atom.make(false);
const NO_ACTIONS = Atom.make(NO_LEAD_ACTIONS);
const NO_SERVER_CONFIG = Atom.make(undefined);

function findCustomSnoozePress(items: ReadonlyArray<AppBarMenuItem>): (() => void) | undefined {
  for (const item of items) {
    if ("items" in item) {
      const found = findCustomSnoozePress(item.items);
      if (found) return found;
    } else if (item.id === "custom") {
      return item.onPress;
    }
  }
  return undefined;
}

/**
 * ThreadHeader's hook: builds the open-thread title menu from the shared mobile thread menu model
 * so it offers every non-list-only thread action alongside lead actions.
 */
export function useLeadTitleMenu(
  thread: EnvironmentThreadShell | undefined,
  items: ReadonlyArray<AppBarMenuItem>,
  cwd: string | null = null,
): ReadonlyArray<AppBarMenuItem> {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  const triage = useThreadListActions();
  const markThreadUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const { catchUp } = useLeadCatchUp();

  const environmentId = thread?.environmentId ?? null;
  const serverConfig = useAtomValue(
    environmentId === null ? NO_SERVER_CONFIG : serverEnvironment.configValueAtom(environmentId),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const operateDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const leadEnabled = useAtomValue(
    environmentId === null ? DISABLED : leadThreads.enabledAtom(environmentId),
  );
  const threadRef = thread === undefined ? null : scopeThreadRef(thread.environmentId, thread.id);
  const isLead = useIsLeadThread(threadRef);
  const leadActions = useAtomValue(
    threadRef === null || !leadEnabled ? NO_ACTIONS : leadThreads.actionsAtom(threadRef),
  );
  const canShareWithGuest = useCanShareWithGuest(environmentId);
  const canMoveThreads = useCanMoveThreads(environmentId);
  const movesWhileWorking = useOpenThreadMovesWhileWorking(threadRef);
  const canMoveWorkspaceBase = useCanMoveThreadWorkspace(environmentId);
  const listedThreadGroups = useAtomValue(environmentThreadShells.listedThreadGroupsAtom);
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread ?? null));

  if (thread === undefined || threadRef === null) {
    return items;
  }

  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const customSnoozePress = findCustomSnoozePress(items);
  const workspacePath = thread.worktreePath ?? cwd;
  const sections = buildMobileThreadTitleMenu(
    {
      thread,
      now,
      canOperate,
      operateDenied,
      serverConfigLoaded: serverConfig !== undefined,
      snoozePresets: serverConfig?.settings.snoozePresets,
      autoSettleOptOutSupported:
        serverConfig?.environment.capabilities.threadAutoSettleOptOut === true,
      canShareWithGuest,
      canMoveWorkspace:
        canMoveWorkspaceBase && threadCanChangeProject(thread) && thread.archivedAt === null,
      canContinueElsewhere:
        canMoveThreads && (threadCanStartHandoff(thread.handoff) || familyIsMoving(thread.handoff)),
      movesWhileWorking,
      canTurnIntoProject: canTurnThreadIntoProject(thread),
      canGroupThreads: canOperate && serverConfig?.settings.threadGroupsEnabled === true,
      threadGroups: listedThreadGroups,
      workspacePath,
      isLead: leadEnabled && isLead,
      leadActions: leadEnabled ? leadActions : null,
    },
    m,
  );

  const runEntry = (entry: MobileThreadMenuEntry) => {
    const id = entry.id;
    if (id.startsWith("lead:")) {
      void leadThreadMenu.run(threadRef, id, m);
      return;
    }
    if (id === "lead-catch-me-up") {
      void catchUp(threadRef);
      return;
    }
    if (id === "pin") return void triage.pinThread(thread);
    if (id === "unpin") return void triage.unpinThread(thread);
    if (id === "settle") return void triage.settleThread(thread);
    if (id === "unsettle") return void triage.unsettleThread(thread);
    if (id === "unsnooze") return void triage.unsnoozeThread(thread);
    if (id === "snooze:custom") {
      customSnoozePress?.();
      return;
    }
    if (id.startsWith("snooze:")) {
      const until = entry.pickSnooze?.();
      if (until) void triage.snoozeThread(thread, until);
      else
        Dialog.alert(
          gt`Could not snooze thread`,
          gt`That snooze time has passed. Choose another time.`,
        );
      return;
    }
    if (id === "mark-unread") {
      void markThreadUnread({
        environmentId: thread.environmentId,
        input: { threadId: thread.id },
      }).then((result) => {
        if (result._tag === "Success") return;
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          m(msg("Could not mark thread unread")),
          (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
            m(msg("The thread could not be marked unread.")),
        );
      });
      return;
    }
    if (id === "rename") return triage.renameThread(thread);
    if (id === "regenerate-title") return void triage.regenerateThreadTitle(thread);
    if (id === "copy-thread") {
      const target = threadChipCopyTarget(threadRef, thread.title, undefined, m);
      void copyThreadReference(target).then((didCopy) => {
        if (!didCopy) Dialog.alert(target.failureTitle, gt`Try copying this thread again.`);
      });
      return;
    }
    if (id === "copy-thread-id") {
      copyTextWithHaptic(thread.id, { target: "thread-id" });
      return;
    }
    if (id === "copy-branch") {
      if (thread.branch) copyTextWithHaptic(thread.branch, { target: "branch" });
      return;
    }
    if (id === "copy-path") {
      if (workspacePath) copyTextWithHaptic(workspacePath, { target: "path" });
      return;
    }
    if (id === "group:new") return addThreadToNewGroup(thread, m);
    if (id === "group:remove") return removeThreadFromGroup(thread, m);
    if (id.startsWith("group:join:")) {
      joinThreadGroup(thread, id.slice("group:join:".length), m);
      return;
    }
    if (id === "move-workspace") {
      navigation.navigate("ThreadWorkspace", {
        environmentId: thread.environmentId,
        threadId: thread.id,
        mode: "project",
      });
      return;
    }
    if (id === "turn-into-project") return void turnThreadIntoProject(thread);
    if (id === "new-thread-on-branch") {
      navigation.dispatch(
        StackActions.push("Thread", {
          draft: {
            requestId: uuidv4(),
            environmentId: String(thread.environmentId),
            projectId: String(thread.projectId),
            branch: thread.branch,
            worktreePath: thread.worktreePath,
          },
        }),
      );
      return;
    }
    if (id === "auto-settle:enabled") return void triage.setThreadAutoSettle(thread, true);
    if (id === "auto-settle:disabled") return void triage.setThreadAutoSettle(thread, false);
    if (id === "continue-elsewhere") {
      navigation.navigate("ThreadHandoff", {
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      return;
    }
    if (id === "share-guest") {
      navigation.navigate("ThreadGuestShare", {
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      return;
    }
    if (id === "archive") {
      void triage.archiveThread(thread).then((archived) => {
        if (archived) goBack();
      });
      return;
    }
    if (id === "delete") {
      triage.confirmDeleteThreads([thread], (deletedKeys) => {
        if (deletedKeys.size > 0) goBack();
      });
    }
  };

  const toAppBarItem = (entry: MobileThreadMenuEntry): AppBarMenuItem => {
    if (entry.children !== undefined) {
      return {
        id: entry.id,
        title: entry.title,
        icon: entry.icon,
        items: entry.children.map(toAppBarItem),
      };
    }
    return {
      id: entry.id,
      title: entry.title,
      icon: entry.icon,
      ...(entry.subtitle === undefined ? {} : { subtitle: entry.subtitle }),
      ...(entry.disabled === true ? { disabled: true } : {}),
      ...(entry.destructive === true ? { destructive: true } : {}),
      // The iOS title menu takes only UIKit's `state` and aborts a dev build on other keys.
      ...(entry.state === undefined
        ? {}
        : Platform.OS === "ios"
          ? ({ state: entry.state } as Record<string, unknown>)
          : { selected: entry.state === "on" }),
      onPress: () => runEntry(entry),
    };
  };

  if (sections.length <= 1) {
    return sections[0]?.items.map(toAppBarItem) ?? [];
  }
  return sections.map((section) => ({
    id: `section:${section.group}`,
    inline: true,
    items: section.items.map(toAppBarItem),
  }));
}
