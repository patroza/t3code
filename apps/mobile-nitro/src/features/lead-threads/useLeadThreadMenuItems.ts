import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { showAlert } from "../../ui/uikit.ts";
import { useLeadCatchUp } from "./useLeadCatchUp.ts";

/**
 * ThreadScreen's hook into the thread menu: start a lead with this thread's project and model, or
 * turn this thread into one and back. Empty while the server has lead threads off.
 */
export function useLeadThreadMenuItems(input: {
  readonly threadRef: ScopedThreadRef;
  readonly shell: EnvironmentThreadShell | null;
  readonly canOperate: boolean;
}) {
  const { threadRef, shell } = input;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const enabled = useAtomValue(leadThreads.enabledAtom(threadRef.environmentId));
  const isLead = useAtomValue(leadThreads.isLeadAtom(threadRef));
  const { catchUp } = useLeadCatchUp();
  const placement = useAtomValue(leadThreads.placementAtom(threadRef));
  const { startsFresh } = useAtomValue(leadThreads.actionsAtom(threadRef));
  // A child answers to its lead, so only a listed thread can become one.
  if (
    !enabled ||
    !input.canOperate ||
    shell === null ||
    shell.lineage.relationshipToParent === "subagent"
  ) {
    return [];
  }
  const settled = (result: Awaited<ReturnType<typeof leadThreads.setLead>>) => {
    if (result._tag !== "Failure") return true;
    if (!isAtomCommandInterrupted(result)) {
      void showAlert(
        m(msg("Could not update the lead thread")),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
      );
    }
    return false;
  };
  const createLead = async () => {
    const { ref, result } = await leadThreads.createLead(
      appAtomRegistry,
      {
        environmentId: threadRef.environmentId,
        projectId: shell.projectId,
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        creationSource: "mobile",
      },
      randomUUID,
    );
    if (settled(result)) navigation.push("Thread", { ...ref, title: "", subtitle: "" });
  };
  const icon = "point.3.connected.trianglepath.dotted";
  return [
    ...(isLead
      ? [
          {
            id: "lead-catch-me-up",
            title: m(msg("Catch me up")),
            icon: "clock.arrow.circlepath",
            onPress: () => void catchUp(threadRef),
          },
        ]
      : []),
    {
      id: "new-lead-thread",
      title: m(msg("New lead thread")),
      icon,
      onPress: () => void createLead(),
    },
    {
      id: "toggle-lead-thread",
      title: isLead
        ? m(msg("Stop leading: make this a normal thread"))
        : m(msg("Make this a lead thread")),
      icon,
      onPress: () =>
        void leadThreads.setLead(appAtomRegistry, threadRef, !isLead, randomUUID).then(settled),
    },
    ...(startsFresh === null
      ? []
      : [
          {
            id: "lead-fresh-start",
            title: startsFresh
              ? m(msg("Stop starting fresh when it gets long"))
              : m(msg("Start fresh when it gets long")),
            icon,
            onPress: () =>
              void leadThreads
                .setStartsFresh(appAtomRegistry, threadRef, !startsFresh, randomUUID)
                .then(settled),
          },
        ]),
    // The native menu is flat, so each lead is an entry of its own.
    ...placement.choices.map((lead) => ({
      id: `put-under-lead:${lead.ref.environmentId}:${lead.ref.threadId}`,
      title: m(msg`Put under ${{ title: lead.title }}`),
      icon: "arrow.turn.down.right",
      selected: lead.current,
      onPress: () =>
        void leadThreads.putUnderLead(appAtomRegistry, threadRef, lead, randomUUID)?.then(settled),
    })),
    ...(placement.tag === null
      ? []
      : [
          {
            id: "take-out-of-lead",
            title: m(msg("Take out of its lead")),
            icon: "arrow.uturn.backward",
            onPress: () =>
              void leadThreads
                .putUnderLead(appAtomRegistry, threadRef, null, randomUUID)
                ?.then(settled),
          },
        ]),
  ];
}
