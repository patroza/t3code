import { useAtomValue } from "@effect/atom-react";
import { leadMenuEntries } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { leadCommandSucceeded, leadThreadMenu } from "./leadThreadMenu.ts";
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
  const actions = useAtomValue(leadThreads.actionsAtom(threadRef));
  // A child answers to its lead, so only a listed thread can become one.
  if (
    !enabled ||
    !input.canOperate ||
    shell === null ||
    shell.lineage.relationshipToParent === "subagent"
  ) {
    return [];
  }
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
    if (leadCommandSucceeded(result, m))
      navigation.push("Thread", { ...ref, title: "", subtitle: "" });
  };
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
      icon: "point.3.connected.trianglepath.dotted",
      onPress: () => void createLead(),
    },
    // The native menu is flat, so each choice is an entry of its own.
    ...leadMenuEntries(actions, m)
      .flatMap(({ id, title, image, subactions }) =>
        subactions === undefined
          ? [{ id, title, icon: image }]
          : subactions.map((choice) => ({
              id: choice.id,
              title:
                id === "lead:check-ins"
                  ? m(msg`Check-ins: ${{ pace: choice.title }}`)
                  : m(msg`Put under ${{ title: choice.title }}`),
              icon: image,
              selected: choice.state === "on",
            })),
      )
      .map((entry) => ({
        ...entry,
        onPress: () => void leadThreadMenu.run(threadRef, entry.id, m),
      })),
  ];
}
