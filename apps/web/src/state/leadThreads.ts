import { useAtomValue } from "@effect/atom-react";
import { createLeadThreadAtoms } from "@t3tools/client-runtime/state/lead-threads";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { create } from "zustand";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";

export const leadThreads = createLeadThreadAtoms(connectionAtomRuntime, {
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  descendantSubagentsAtom: environmentThreadShells.descendantSubagentsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

const NOT_LEAD = Atom.make(false);

export const useIsLeadThread = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.isLeadAtom(ref));

interface LeadWorkState {
  readonly shown: ReadonlySet<string>;
  readonly toggle: (ref: ScopedThreadRef) => void;
}

/** Leads whose own work the user asked to see, until the window reloads. */
export const useLeadWork = create<LeadWorkState>((set) => ({
  shown: new Set(),
  toggle: (ref) =>
    set(({ shown }) => {
      const next = new Set(shown);
      if (!next.delete(threadKey(ref))) next.add(threadKey(ref));
      return { shown: next };
    }),
}));

export const useLeadWorkShown = (ref: ScopedThreadRef | null) =>
  useLeadWork((state) => ref !== null && state.shown.has(threadKey(ref)));
