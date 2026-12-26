import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { leadMenuEntries, NO_LEAD_ACTIONS } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react-native";
import { useContext } from "react";
import * as Atom from "effect/reactivity/Atom";

import type { AppBarMenuItem } from "../../components/ui/AppBar";
import { uuidv4 } from "../../lib/uuid";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell, watchShownPage } from "../threads/threadForkNavigation";
import { leadCommandSucceeded, leadThreadMenu } from "./leadThreadMenu";
import { useLeadCatchUp } from "./useLeadCatchUp";

const DISABLED = Atom.make(false);
const NO_ACTIONS = Atom.make(NO_LEAD_ACTIONS);

/**
 * ThreadRouteScreen's hook into the thread's actions menu: start a lead with this thread's project
 * and model, or turn this thread into one and back. Empty while the server has lead threads off.
 */
export function useLeadThreadMenuItems(
  thread: EnvironmentThreadShell | null,
): ReadonlyArray<AppBarMenuItem> {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const selectDetail = useSelectWorkspaceDetail();
  const environmentId = thread?.environmentId ?? null;
  const enabled = useAtomValue(
    environmentId === null ? DISABLED : leadThreads.enabledAtom(environmentId),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const threadRef = thread === null ? null : scopeThreadRef(thread.environmentId, thread.id);
  const isLead = useIsLeadThread(threadRef);
  const { catchUp } = useLeadCatchUp();
  const actions = useAtomValue(
    threadRef === null ? NO_ACTIONS : leadThreads.actionsAtom(threadRef),
  );
  // A child answers to its lead, so only a listed thread can become one.
  if (
    thread === null ||
    threadRef === null ||
    !enabled ||
    !canOperate ||
    thread.lineage.relationshipToParent === "subagent"
  ) {
    return [];
  }
  const createLead = async () => {
    const stillOnSourcePage = watchShownPage();
    const { ref, result } = await leadThreads.createLead(
      registry,
      {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        creationSource: "mobile",
      },
      uuidv4,
    );
    if (
      !leadCommandSucceeded(result, m) ||
      !(await waitForThreadShell(ref)) ||
      !stillOnSourcePage()
    )
      return;
    selectDetail({ name: "Thread", params: ref });
  };
  return [
    ...(isLead
      ? [
          {
            id: "lead-catch-me-up",
            title: gt`Catch me up`,
            icon: "clock.arrow.circlepath" as const,
            onPress: () => void catchUp(threadRef),
          },
        ]
      : []),
    {
      id: "new-lead-thread",
      title: gt`New lead thread`,
      icon: "point.3.connected.trianglepath.dotted",
      onPress: () => void createLead(),
    },
    ...leadMenuEntries(actions, m).map(({ id, title, image, subactions }) => ({
      id,
      title,
      icon: image,
      ...(subactions === undefined
        ? { onPress: () => void leadThreadMenu.run(threadRef, id, m) }
        : {
            items: subactions.map((entry) => ({
              id: entry.id,
              title: entry.title,
              selected: entry.state === "on",
              onPress: () => void leadThreadMenu.run(threadRef, entry.id, m),
            })),
          }),
    })),
  ];
}
