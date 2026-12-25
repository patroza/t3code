import { useAtomValue } from "@effect/atom-react";
import { createLeadThreadAtoms, NO_LEAD_ACTIONS } from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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
