import { useAtomValue } from "@effect/atom-react";
import {
  buildMobileThreadTitleMenu,
  type MobileThreadMenuEntry,
} from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { familyIsMoving } from "@t3tools/client-runtime/state/family-move";
import {
  threadCanChangeProject,
  threadCanStartHandoff,
} from "@t3tools/client-runtime/state/peerLinks";
import { threadTitleActions, threadTitleDeadline } from "@t3tools/client-runtime/state/thread-list";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { useOpenThreadMovesWhileWorking } from "../../state/movesWhileWorkingFork.ts";
import { beginNewChat, updateNewChat } from "../../state/newChat.ts";
import { useCanMoveThreads } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  serverEnvironment,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/server.ts";
import { useNowAfter, useThreadListNow } from "../../state/threadList.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";
import { alert, chooseOption, copyText } from "../../ui/uikit.ts";
import {
  addThreadToNewGroup,
  joinThreadGroup,
  removeThreadFromGroup,
} from "../home/threadGroupActions.ts";
import * as Actions from "../home/threadListActions.ts";
import { useCanShareWithGuest } from "../thread/ThreadGuestShareScreen.tsx";
import { useCanMoveThreadWorkspace } from "../thread/useThreadWorkspace.ts";
import { leadThreadMenu } from "./leadThreadMenu.ts";
import { useLeadCatchUp } from "./useLeadCatchUp.ts";

interface TitleMenu {
  readonly items: ReadonlyArray<NavigationFilter>;
  readonly onSelect: (id: string) => void | Promise<void>;
}

/**
 * ThreadScreen's hook: builds the open-thread title menu from the shared mobile thread menu model
 * so it offers every non-list-only thread action alongside lead actions.
 */
export function useLeadTitleMenu(
  threadRef: ScopedThreadRef,
  shell: EnvironmentThreadShell | null,
  menu: TitleMenu | undefined,
): TitleMenu | undefined {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { catchUp } = useLeadCatchUp();

  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const operateDenied = useEnvironmentScopeDenied(
    threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const leadEnabled = useAtomValue(leadThreads.enabledAtom(threadRef.environmentId));
  const isLead = useAtomValue(leadThreads.isLeadAtom(threadRef));
  const leadActions = useAtomValue(leadThreads.actionsAtom(threadRef));
  const canShareWithGuest = useCanShareWithGuest(threadRef.environmentId);
  const canMoveThreads = useCanMoveThreads(threadRef.environmentId);
  const movesWhileWorking = useOpenThreadMovesWhileWorking(threadRef);
  const canMoveWorkspaceBase = useCanMoveThreadWorkspace(threadRef.environmentId);
  const listedThreadGroups = useAtomValue(environmentThreadShells.listedThreadGroupsAtom);
  const project = useAtomValue(
    projectAtomOrNone(threadRef.environmentId, shell?.projectId ?? null),
  );
  const listNow = useThreadListNow(shell ? [shell] : []);
  const gateNow = useNowAfter(threadTitleDeadline(shell));

  if (shell === null) return menu;

  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const workspacePath = shell.worktreePath ?? project?.workspaceRoot ?? null;
  const sections = buildMobileThreadTitleMenu(
    {
      thread: shell,
      now,
      canOperate,
      operateDenied,
      serverConfigLoaded: serverConfig !== undefined,
      snoozePresets: serverConfig?.settings.snoozePresets,
      autoSettleOptOutSupported:
        serverConfig?.environment.capabilities.threadAutoSettleOptOut === true,
      canShareWithGuest,
      canMoveWorkspace:
        canMoveWorkspaceBase && threadCanChangeProject(shell) && shell.archivedAt === null,
      canContinueElsewhere:
        canMoveThreads && (threadCanStartHandoff(shell.handoff) || familyIsMoving(shell.handoff)),
      movesWhileWorking,
      canTurnIntoProject:
        shell.lineage.sideChat !== true &&
        shell.worktreePath !== null &&
        project?.isScratch === true &&
        serverConfig?.environment.capabilities.threadProjectFromScratch === true,
      canGroupThreads: canOperate && serverConfig?.settings.threadGroupsEnabled === true,
      threadGroups: listedThreadGroups,
      workspacePath,
      isLead: leadEnabled && isLead,
      leadActions: leadEnabled ? leadActions : null,
    },
    m,
  );

  const topEntries = sections.flatMap((section) => section.items);
  if (topEntries.length === 0) return menu;

  const leaveThread = () => {
    if (navigation.canGoBack()) navigation.goBack();
  };

  const runEntry = async (entry: MobileThreadMenuEntry): Promise<void> => {
    const id = entry.id;
    if (id.startsWith("lead:")) {
      leadThreadMenu.run(threadRef, id, m);
      return;
    }
    if (id === "lead-catch-me-up") {
      void catchUp(threadRef);
      return;
    }
    if (id === "pin") return void Actions.pinThread(shell);
    if (id === "unpin") return void Actions.unpinThread(shell);
    if (id === "settle") return void Actions.settleThread(shell);
    if (id === "unsettle") return void Actions.unsettleThread(shell);
    if (id === "unsnooze") return void Actions.unsnoozeThread(shell);
    if (id === "snooze:custom" || id.startsWith("snooze:")) {
      const until =
        id === "snooze:custom" ? await Actions.chooseCustomSnooze() : entry.pickSnooze?.();
      if (!until) {
        if (id !== "snooze:custom") {
          alert(
            m(msg("Could not snooze thread")),
            m(msg("That snooze time has passed. Choose another time.")),
          );
        }
        return;
      }
      const current = appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
      const live = current && threadTitleActions(current, new Date().toISOString());
      if (!current || !live || live.primary === "unsnoozeThread") {
        alert(m(msg("Could not snooze thread")), m(msg("This action is unavailable.")));
        return;
      }
      await Actions.snoozeThread(current, until);
      return;
    }
    if (id === "mark-unread") {
      Actions.markThreadUnread(shell);
      return;
    }
    if (id === "rename") return void Actions.renameThread(shell);
    if (id === "regenerate-title") return void Actions.regenerateThreadTitle(shell);
    if (id === "copy-thread") {
      copyText(threadChipCopyTarget(threadRef, shell.title, undefined, m).value);
      return;
    }
    if (id === "copy-thread-id") {
      copyText(shell.id);
      return;
    }
    if (id === "copy-branch") {
      if (shell.branch) copyText(shell.branch);
      return;
    }
    if (id === "copy-path") {
      if (workspacePath) copyText(workspacePath);
      return;
    }
    if (id === "group:new") return void addThreadToNewGroup(shell);
    if (id === "group:remove") {
      removeThreadFromGroup(shell);
      return;
    }
    if (id.startsWith("group:join:")) {
      const groupId = id.slice("group:join:".length);
      const group = listedThreadGroups.find((candidate) => candidate.id === groupId);
      if (group) joinThreadGroup(shell, group);
      return;
    }
    if (id === "move-workspace") {
      navigation.push("ThreadWorkspace", {
        environmentId: shell.environmentId,
        threadId: shell.id,
        mode: "project",
      });
      return;
    }
    if (id === "turn-into-project") return void Actions.turnThreadIntoProject(shell);
    if (id === "new-thread-on-branch") {
      beginNewChat();
      updateNewChat({
        environmentId: shell.environmentId,
        projectId: shell.projectId,
        workspaceMode: shell.worktreePath == null ? "local" : "worktree",
        baseBranch: shell.branch,
      });
      selectSplitDetail<DetailRoutes, "NewChat">(navigation, splitRole, "NewChat", undefined);
      return;
    }
    if (id === "auto-settle:enabled") return void Actions.setThreadAutoSettle(shell, true);
    if (id === "auto-settle:disabled") return void Actions.setThreadAutoSettle(shell, false);
    if (id === "continue-elsewhere") {
      navigation.push("ThreadHandoff", {
        environmentId: shell.environmentId,
        threadId: shell.id,
      });
      return;
    }
    if (id === "share-guest") {
      navigation.push("ThreadGuestShare", {
        environmentId: shell.environmentId,
        threadId: shell.id,
      });
      return;
    }
    if (id === "archive") {
      if (await Actions.archiveThread(shell)) leaveThread();
      return;
    }
    if (id === "delete") {
      if (await Actions.confirmDeleteThread(shell)) leaveThread();
    }
  };

  return {
    items: topEntries.map((entry) => ({
      id: entry.id,
      title: entry.title,
      group: entry.group,
      on: entry.state === "on",
      systemImage: entry.icon,
      ...(entry.subtitle === undefined ? {} : { subtitle: entry.subtitle }),
      ...(entry.disabled === true ? { disabled: true } : {}),
      ...(entry.destructive === true ? { destructive: true } : {}),
    })),
    onSelect: async (id) => {
      const found = topEntries.find((candidate) => candidate.id === id);
      if (found === undefined) return menu?.onSelect(id);
      if (found.disabled) return;
      let current: MobileThreadMenuEntry = found;
      // The native title menu is flat on iOS, so nested submenus ask step by step.
      while (current.children !== undefined) {
        const enabledChildren = current.children.filter((child) => !child.disabled);
        if (enabledChildren.length === 0) return;
        const index = await chooseOption(
          current.title,
          enabledChildren.map((child) => ({
            title: [child.title, child.subtitle].filter(Boolean).join(" · "),
            selected: child.state === "on",
          })),
        );
        const choice = enabledChildren[index];
        if (!choice) return;
        current = choice;
      }
      await runEntry(current);
    },
  };
}
