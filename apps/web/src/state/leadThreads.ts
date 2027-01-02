import { useAtomValue } from "@effect/atom-react";
import {
  createLeadProjectsAtom,
  createOverviewAtoms,
  indexLeadProjects,
} from "@t3tools/client-runtime/state/lead-row";
import { withOpenCards } from "@t3tools/client-runtime/state/open-card-row";
import {
  type ProjectGroupingSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  leadQueue,
  createLeadThreadAtoms,
  NO_LEAD_ACTIONS,
} from "@t3tools/client-runtime/state/lead-threads";
import type { ThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import { openRequestsOf } from "@t3tools/client-runtime/state/open-requests";
import { createPlaceFinder } from "@t3tools/client-runtime/state/question-place";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { useClientSettings } from "../hooks/useSettings";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentProjects } from "./projects";
import { serverEnvironment } from "./server";
import {
  environmentThreadDetails,
  environmentThreadStateAtom,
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
  threadStateAtom: environmentThreadStateAtom,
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

export const useIsLeadThread = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.isLeadAtom(ref));

const FULL_VIEW = Atom.make("all" as const);

/** Whether the timeline shows it, which is once it has loaded. */
export const useLeadWorkShown = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? FULL_VIEW : leadThreads.viewAtom(ref)) === "all";

export const useLeadRefreshesQuietly = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NOT_LEAD : leadThreads.refreshesQuietlyAtom(ref));

const NO_ACTIONS = Atom.make(NO_LEAD_ACTIONS);

/** What can be done with a thread: lead or stop, the leads it can go under, taking it out. */
export const useLeadActions = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NO_ACTIONS : leadThreads.actionsAtom(ref));

const NEVER = Atom.make(null);

export const useLeadSince = (ref: ScopedThreadRef | null) =>
  useAtomValue(ref === null ? NEVER : leadThreads.sinceAtom(ref));

const NO_ITEMS = Atom.make<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>([]);

/** ThreadTimeline's hook: a lead's last messages from before the loaded history, and open cards. */
export function useWithEarlierLeadMessages(
  ref: ScopedThreadRef | null,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const earlier = useAtomValue(ref === null ? NO_ITEMS : leadThreads.earlierMessagesAtom(ref));
  return withOpenCards(earlier.length === 0 ? items : [...earlier, ...items]);
}

const projectIndexAtom = Atom.family((settings: ProjectGroupingSettings) =>
  Atom.make((get) =>
    indexLeadProjects({
      projects: get(environmentProjects.projectsAtom),
      settings,
      preferredEnvironmentId: get(primaryEnvironmentIdAtom),
    }),
  ),
);

const leadProjectsAtom = Atom.family(
  ({ ref, settings }: { ref: ScopedThreadRef; settings: ProjectGroupingSettings }) =>
    createLeadProjectsAtom(leadThreads.projectRefsAtom(ref), projectIndexAtom(settings)),
);

/** Every project's name and pictures as leads show them. */
export const useLeadProjectIndex = () =>
  useAtomValue(projectIndexAtom(useClientSettings(selectProjectGroupingSettings)));

/** The projects a lead's row shows: its own, then those of its open threads. */
export const useLeadProjects = (ref: ScopedThreadRef) =>
  useAtomValue(
    leadProjectsAtom({ ref, settings: useClientSettings(selectProjectGroupingSettings) }),
  );

const NONE_HIDDEN = Atom.make(0);

/** The queue's hook: a lead shows only the user's own queued messages. */
export function useLeadQueue(ref: ScopedThreadRef, queue: ThreadQueueWorkflowState | null) {
  return leadQueue(queue, useAtomValue(leadThreads.viewAtom(ref)));
}

/** The queue count's hook: what useLeadQueue leaves of it. */
export const useLeadQueuedCount = (ref: ScopedThreadRef | null, count: number) =>
  Math.max(0, count - useAtomValue(ref === null ? NONE_HIDDEN : leadThreads.hiddenQueuedAtom(ref)));
