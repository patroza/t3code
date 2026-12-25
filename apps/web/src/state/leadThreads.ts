import { useAtomValue } from "@effect/atom-react";
import { createLeadThreadAtoms, NO_LEAD_ACTIONS } from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";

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

const NOT_LEAD = Atom.make(false);

export const useIsLeadThread = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.isLeadAtom(ref));

export const useLeadWorkShown = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.workShownAtom(ref));

const NO_ACTIONS = Atom.make(NO_LEAD_ACTIONS);

/** What can be done with a thread: lead or stop, the leads it can go under, taking it out. */
export const useLeadActions = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NO_ACTIONS : leadThreads.actionsAtom(ref));

const NEVER = Atom.make(null);

export const useLeadSince = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NEVER : leadThreads.sinceAtom(ref));

const NO_ITEMS = Atom.make<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>([]);

/** ThreadTimeline's hook: a lead's last messages from before the loaded history go in front of it. */
export function useWithEarlierLeadMessages(
  ref: ScopedThreadRef | null,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const earlier = useAtomValue(ref === null ? NO_ITEMS : leadThreads.earlierMessagesAtom(ref));
  return earlier.length === 0 ? items : [...earlier, ...items];
}
