import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { leadMenuEntries, NO_LEAD_ACTIONS } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react-native";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { leadThreadMenu } from "./leadThreadMenu";
import { useLeadCatchUp } from "./useLeadCatchUp";

const DISABLED = Atom.make(false);
const NO_ACTIONS = Atom.make(NO_LEAD_ACTIONS);

/**
 * ThreadHeader's hook: the menu behind the thread's title, with "Catch me up" before the thread's
 * own actions and the lead settings after them. A header button of its own would leave a narrow
 * phone no room for the title. Unchanged while the server has lead threads off.
 */
export function useLeadTitleMenu(
  thread: EnvironmentThreadShell | undefined,
  items: ReadonlyArray<AppBarMenuItem>,
): ReadonlyArray<AppBarMenuItem> {
  const gt = useGT();
  const m = useMessages();
  const environmentId = thread?.environmentId ?? null;
  const enabled = useAtomValue(
    environmentId === null ? DISABLED : leadThreads.enabledAtom(environmentId),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const threadRef = thread === undefined ? null : scopeThreadRef(thread.environmentId, thread.id);
  const isLead = useIsLeadThread(threadRef);
  const { catchUp } = useLeadCatchUp();
  const actions = useAtomValue(
    threadRef === null ? NO_ACTIONS : leadThreads.actionsAtom(threadRef),
  );
  // A child answers to its lead, so only a listed thread can become one.
  if (
    threadRef === null ||
    !enabled ||
    !canOperate ||
    thread?.lineage.relationshipToParent === "subagent"
  ) {
    return items;
  }
  return [
    ...(isLead
      ? [
          {
            id: "lead-catch-me-up",
            title: gt`Catch me up`,
            icon: "clock.arrow.circlepath",
            onPress: () => void catchUp(threadRef),
          },
        ]
      : []),
    ...items,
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
              // The iOS title menu takes only UIKit's `state` and aborts a dev build on other keys.
              ...(Platform.OS === "ios"
                ? { state: entry.state }
                : { selected: entry.state === "on" }),
              onPress: () => void leadThreadMenu.run(threadRef, entry.id, m),
            })),
          }),
    })),
  ];
}
