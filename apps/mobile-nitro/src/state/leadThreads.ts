import { useAtomValue } from "@effect/atom-react";
import {
  createLeadThreadAtoms,
  LEAD_SYNC_SHOW_DELAY_MS,
  leadQueue,
  leadTurnItems,
  withLeadPlacements,
} from "@t3tools/client-runtime/state/lead-threads";
import {
  createLeadProjectsAtom,
  createOverviewAtoms,
  indexLeadProjects,
} from "@t3tools/client-runtime/state/lead-row";
import { withOpenCards } from "@t3tools/client-runtime/state/open-card-row";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import { openRequestsOf } from "@t3tools/client-runtime/state/open-requests";
import { createPlaceFinder } from "@t3tools/client-runtime/state/question-place";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useMessages } from "../i18n/messages.ts";
import { peerLinkEnvironment } from "./peerLinks.ts";
import { environmentPresentations } from "./environments.ts";
import { preferencesAtom } from "./preferences.ts";
import { serverEnvironment } from "./server.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreads,
  environmentThreadShells,
  threadEnvironment,
  threadFamilies,
} from "./threads.ts";

export const leadThreads = createLeadThreadAtoms(connectionAtomRuntime, {
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  descendantSubagentsAtom: environmentThreadShells.descendantSubagentsAtom,
  pendingRequestsAtom: openRequestsOf(environmentThreadDetails).askedRequestsAtom,
  ownRequestsAtom: openRequestsOf(environmentThreadDetails).ownRequestsAtom,
  threadStateAtom: environmentThreads.stateAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  subagentsAtom: environmentThreadDetails.subagentsSourceAtom,
  leadAsksAtom: environmentThreadShells.leadAsksAtom,
  snoozedLeadAsksAtom: environmentThreadShells.snoozedLeadAsksAtom,
  snoozedRequestsAtom: openRequestsOf(environmentThreadDetails).snoozedRequestsAtom,
  workflowsLiveAcross: serverEnvironment.workflowsLiveAcross,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  visibleTurnItemsAtom: environmentThreadDetails.timelineVisibleTurnItemsAtom,
  structureValueAtom: environmentThreadDetails.structureValueAtom,
  linkedThreadViewAtom: peerLinkEnvironment.threadView,
  scheduledTasksLive: serverEnvironment.scheduledTasksLive,
});

export const { overviewAtom, leadFamiliesAtom } = createOverviewAtoms({
  presentationsAtom: environmentPresentations.presentationsAtom,
  threadShells: environmentThreadShells,
  threadFamilies,
  leadThreads,
});

/** Finds where a question came up in its thread, loading history up to it if needed. */
export const findQuestionPlace = createPlaceFinder({
  stateAtom: environmentThreadDetails.stateAtom,
  viewAtom: leadThreads.viewAtom,
  sinceAtom: leadThreads.sinceAtom,
  earlierMessagesAtom: leadThreads.earlierMessagesAtom,
  loadEarlier: async (registry, { environmentId, threadId }, throughEntryId) => {
    const input = {
      threadId,
      ...(throughEntryId === undefined ? {} : { throughEntryId }),
    };
    const result = await runAtomCommand(
      registry,
      threadEnvironment.loadEarlierHistory,
      { environmentId, input },
      { reportFailure: false },
    );
    return result._tag === "Success" ? result.value._tag : "error";
  },
});

const NOT_LEAD = Atom.make(false);

export const useIsLeadThread = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.isLeadAtom(ref));

/** Every project's name and pictures as leads show them. */
export const leadProjectIndexAtom = Atom.make((get) =>
  indexLeadProjects({
    projects: get(environmentProjects.projectsAtom),
    settings: {
      sidebarProjectGroupingMode: get(preferencesAtom).projectGroupingMode,
      sidebarProjectGroupingOverrides: {},
    },
  }),
);

/** The projects a lead's row shows: its own, then those of its open threads. Empty for others. */
export const leadProjectsAtom = Atom.family((ref: ScopedThreadRef) =>
  createLeadProjectsAtom(leadThreads.projectRefsAtom(ref), leadProjectIndexAtom),
);

const NO_INPUTS: ReadonlyArray<EnvironmentThreadShell> = [];

/** The "needs input" pill opens a thread; a lead shows the question itself, so it has no pill. */
export const usePillInputs = (
  ref: ScopedThreadRef,
  inputs: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> => (useIsLeadThread(ref) ? NO_INPUTS : inputs);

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
      withOpenCards(
        view === "all"
          ? items
          : leadTurnItems([...earlier, ...items], { isWorking: view === "working", leadSince }),
      ),
    [earlier, items, leadSince, view],
  );
}

/** ThreadScreen's hook: a lead that shows its saved messages refreshes in silence for longer. */
export function useLeadSyncDelay(ref: ScopedThreadRef, showDelayMs: number): number {
  return useAtomValue(leadThreads.refreshesQuietlyAtom(ref))
    ? LEAD_SYNC_SHOW_DELAY_MS
    : showDelayMs;
}

/** ThreadScreen's hook: the calmer label of that refresh. */
export function useLeadSyncLabel(ref: ScopedThreadRef, label: string): string {
  const m = useMessages();
  return useAtomValue(leadThreads.refreshesQuietlyAtom(ref)) ? m(msg("Updating…")) : label;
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

/** The queue sheet's hook: a lead shows only the user's own queued messages. */
export function useLeadQueue(ref: ScopedThreadRef, queue: ThreadQueueWorkflowState | null) {
  return leadQueue(queue, useAtomValue(leadThreads.viewAtom(ref)));
}

/** The queue pill's hook: what useLeadQueue leaves of the count. */
export const useLeadQueuedCount = (ref: ScopedThreadRef, count: number) =>
  Math.max(0, count - useAtomValue(leadThreads.hiddenQueuedAtom(ref)));
