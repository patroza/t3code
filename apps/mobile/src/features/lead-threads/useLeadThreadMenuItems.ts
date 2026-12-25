import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { NO_LEAD_ACTIONS } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react-native";
import { useContext } from "react";
import * as Atom from "effect/reactivity/Atom";

import type { AppBarMenuItem } from "../../components/ui/AppBar";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell, watchShownPage } from "../threads/threadForkNavigation";
import { useLeadCatchUp } from "./useLeadCatchUp";

const DISABLED = Atom.make(false);
const NO_ACTIONS = Atom.make(NO_LEAD_ACTIONS);
const NOWHERE = Atom.make({ tag: null, choices: [] });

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
  const placement = useAtomValue(
    threadRef === null ? NOWHERE : leadThreads.placementAtom(threadRef),
  );
  const { startsFresh } = useAtomValue(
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
  const settled = (result: Awaited<ReturnType<typeof leadThreads.setLead>>) => {
    if (result._tag !== "Failure") return true;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update the lead thread`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
    return false;
  };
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
    if (!settled(result) || !(await waitForThreadShell(ref)) || !stillOnSourcePage()) return;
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
    {
      id: "toggle-lead-thread",
      title: isLead ? gt`Stop leading: make this a normal thread` : gt`Make this a lead thread`,
      icon: "point.3.connected.trianglepath.dotted",
      onPress: () => void leadThreads.setLead(registry, threadRef, !isLead, uuidv4).then(settled),
    },
    ...(startsFresh === null
      ? []
      : [
          {
            id: "lead-fresh-start",
            title: startsFresh
              ? gt`Stop starting fresh when it gets long`
              : gt`Start fresh when it gets long`,
            icon: "point.3.connected.trianglepath.dotted" as const,
            onPress: () =>
              void leadThreads
                .setStartsFresh(registry, threadRef, !startsFresh, uuidv4)
                .then(settled),
          },
        ]),
    ...(placement.choices.length === 0
      ? []
      : [
          {
            id: "put-under-lead",
            title: gt`Put under a lead`,
            icon: "arrow.turn.down.right",
            items: placement.choices.map((lead) => ({
              id: `${lead.ref.environmentId}:${lead.ref.threadId}`,
              title: lead.title,
              selected: lead.current,
              onPress: () =>
                void leadThreads.putUnderLead(registry, threadRef, lead, uuidv4)?.then(settled),
            })),
          },
        ]),
    ...(placement.tag === null
      ? []
      : [
          {
            id: "take-out-of-lead",
            title: gt`Take out of its lead`,
            icon: "arrow.uturn.backward",
            onPress: () =>
              void leadThreads.putUnderLead(registry, threadRef, null, uuidv4)?.then(settled),
          },
        ]),
  ];
}
