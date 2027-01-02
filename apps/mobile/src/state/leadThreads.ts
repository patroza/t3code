import { useAtomValue } from "@effect/atom-react";
import {
  createLeadProjectsAtom,
  createOverviewAtoms,
  indexLeadProjects,
} from "@t3tools/client-runtime/state/lead-row";
import { withOpenCards } from "@t3tools/client-runtime/state/open-card-row";
import {
  createLeadThreadAtoms,
  leadQueue,
  leadSyncStatus,
  leadTurnItems,
} from "@t3tools/client-runtime/state/lead-threads";
import type { ThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { openRequestsOf } from "@t3tools/client-runtime/state/open-requests";
import { createPlaceFinder } from "@t3tools/client-runtime/state/question-place";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { mobilePreferencesAtom } from "./preferences";
import {
  DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  resolveMobileProjectGroupingSettings,
} from "./project-grouping.logic";
import { environmentProjects } from "./projects";
import { serverEnvironment } from "./server";
import {
  environmentThreadDetails,
  environmentThreads,
  environmentThreadShells,
  threadEnvironment,
  threadFamilies,
} from "./threads";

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
      // The timeline draws gaps, so a question far back loads as the page around it.
      ...(throughEntryId === undefined ? {} : { throughEntryId, detach: true }),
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
const FULL_VIEW = Atom.make("all" as const);
const NEVER = Atom.make(null);
const NO_ITEMS = Atom.make<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>([]);

export const useIsLeadThread = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.isLeadAtom(ref));

const NO_INPUTS: ReadonlyArray<EnvironmentThreadShell> = [];

/** The "needs input" pill opens a thread; a lead shows the question itself, so it has no pill. */
export const usePillInputs = (
  ref: ScopedThreadRef | null,
  inputs: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> => (useIsLeadThread(ref) ? NO_INPUTS : inputs);

/** ThreadDetailScreen's hook: a lead's timeline without its own work, any other one unchanged. */
export function useLeadTurnItems(
  ref: ScopedThreadRef | null,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const view = useAtomValue(ref === null ? FULL_VIEW : leadThreads.viewAtom(ref));
  const leadSince = useAtomValue(ref === null ? NEVER : leadThreads.sinceAtom(ref));
  const earlier = useAtomValue(ref === null ? NO_ITEMS : leadThreads.earlierMessagesAtom(ref));
  return withOpenCards(
    view === "all"
      ? items
      : leadTurnItems([...earlier, ...items], { isWorking: view === "working", leadSince }),
  );
}

/** ThreadDetailScreen's hook: upstream's agent pill and row miss a lead's threads that woke by themselves. */
export function useShowsAgents(ref: ScopedThreadRef | null, hasSubagents: boolean): boolean {
  const view = useAtomValue(ref === null ? FULL_VIEW : leadThreads.viewAtom(ref));
  return hasSubagents && view === "all";
}

/**
 * ThreadRouteScreen's hook: `useDelayedStatus` arguments for the sync label. A lead that shows its
 * saved messages refreshes in silence first, then with a calmer label.
 */
export function useLeadSyncLabel(
  ref: ScopedThreadRef | null,
  showsMessages: boolean,
  key: string,
  label: string | null,
  showDelayMs: number,
) {
  const m = useMessages();
  const isQuiet = useAtomValue(ref === null ? NOT_LEAD : leadThreads.refreshesQuietlyAtom(ref));
  const quiet = isQuiet && showsMessages && label !== null;
  return leadSyncStatus(quiet, key, quiet ? m(msg("Updating…")) : label, showDelayMs);
}

/** What useThreadList takes to place leads by what their threads do. */
export const useLeadPlacements = () => useAtomValue(leadThreads.placementsAtom);

/** Every project's name and pictures as leads show them. */
export const leadProjectIndexAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return indexLeadProjects({
    projects: get(environmentProjects.projectsAtom),
    settings: AsyncResult.isSuccess(preferences)
      ? resolveMobileProjectGroupingSettings(preferences.value)
      : DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  });
});

/** The projects a lead's row shows: its own, then those of its open threads. Empty for others. */
export const leadProjectsAtom = Atom.family((ref: ScopedThreadRef) =>
  createLeadProjectsAtom(leadThreads.projectRefsAtom(ref), leadProjectIndexAtom),
);

const NONE_HIDDEN = Atom.make(0);

/** The queue's hook: a lead shows only the user's own queued messages. */
export function useLeadQueue(ref: ScopedThreadRef, queue: ThreadQueueWorkflowState | null) {
  return leadQueue(queue, useAtomValue(leadThreads.viewAtom(ref)));
}

/** The queue count's hook: what useLeadQueue leaves of it. */
export const useLeadQueuedCount = (ref: ScopedThreadRef | null, count: number) =>
  Math.max(0, count - useAtomValue(ref === null ? NONE_HIDDEN : leadThreads.hiddenQueuedAtom(ref)));
