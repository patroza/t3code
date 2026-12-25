import { useAtomValue } from "@effect/atom-react";
import { createLeadThreadAtoms } from "@t3tools/client-runtime/state/lead-threads";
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

const NOWHERE = Atom.make({ tag: null, choices: [] });

/** The leads a thread can be put under, and the tag of the one it is under. */
export const useLeadPlacement = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOWHERE : leadThreads.placementAtom(ref));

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
