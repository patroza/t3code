import { useAtomValue } from "@effect/atom-react";
import { createLeadThreadAtoms } from "@t3tools/client-runtime/state/lead-threads";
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
  linkedThreadViewAtom: peerLinkEnvironment.threadView,
});

const NOT_LEAD = Atom.make(false);

export const useIsLeadThread = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.isLeadAtom(ref));

export const useLeadWorkShown = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.workShownAtom(ref));
