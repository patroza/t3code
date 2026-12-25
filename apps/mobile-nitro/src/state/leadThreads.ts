import { useAtomValue } from "@effect/atom-react";
import {
  createLeadThreadAtoms,
  leadTurnItems,
  withLeadPlacements,
} from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { peerLinkEnvironment } from "./peerLinks.ts";
import { environmentPresentations } from "./environments.ts";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads.ts";

export const leadThreads = createLeadThreadAtoms(connectionAtomRuntime, {
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  descendantSubagentsAtom: environmentThreadShells.descendantSubagentsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  subagentsAtom: environmentThreadDetails.subagentsSourceAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  visibleTurnItemsAtom: environmentThreadDetails.timelineVisibleTurnItemsAtom,
  linkedThreadViewAtom: peerLinkEnvironment.threadView,
});

/** The timeline's hook: a lead's items without its own work, any other thread's unchanged. */
export function useLeadTurnItems(
  ref: ScopedThreadRef,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const view = useAtomValue(leadThreads.viewAtom(ref));
  const leadSince = useAtomValue(leadThreads.sinceAtom(ref));
  const earlier = useAtomValue(leadThreads.earlierMessagesAtom(ref));
  return useMemo(
    () =>
      view === "all"
        ? items
        : leadTurnItems([...earlier, ...items], { isWorking: view === "working", leadSince }),
    [earlier, items, leadSince, view],
  );
}

/** ThreadScreen's hook: upstream's agent pill and row miss a lead's threads that woke by themselves. */
export function useShowsAgents(ref: ScopedThreadRef, hasSubagents: boolean): boolean {
  const view = useAtomValue(leadThreads.viewAtom(ref));
  return hasSubagents && view === "all";
}

/** The thread list's hook: places leads by what their threads do. */
export function useLeadInbox<
  Inbox extends { readonly isWorking: (thread: EnvironmentThreadShell) => boolean },
>(inbox: Inbox, queuedThreadKeys?: ReadonlySet<string>) {
  const placements = useAtomValue(leadThreads.placementsAtom);
  return useMemo(
    () => withLeadPlacements(placements, inbox, queuedThreadKeys),
    [placements, inbox, queuedThreadKeys],
  );
}
