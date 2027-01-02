/** Fork: what a lead thread shows its user. See packages/shared/src/leadThreads.ts. */
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  type EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { LEAD_THREAD_WS_METHODS } from "@t3tools/contracts/leadThreadRpc";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2CreationSource,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import {
  FRESH_START_TAG,
  isInCaptainSystem,
  isLeadThread,
  LEAD_THREAD_TAG,
  ledByTag,
  ledByTagOf,
  mayStartFresh,
} from "@t3tools/shared/leadThreads";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  filterLeadRows,
  filterLeadTurnItems,
  leadFromUserKind,
  leadItemTypeKind,
  leadReplyKind,
  type LeadView,
} from "@t3tools/shared/leadView";
import {
  canTellSnoozedRequest,
  dueSince,
  snoozedTold,
  snoozeTag,
  snoozeTagsOf,
} from "@t3tools/shared/questionSnooze";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";
import { type M, mSource, msg, type Msg, part, plural } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import type { LinkedThreadView } from "../linkedThread.ts";
import {
  legacyThreadPullRequestKey,
  linkedPullRequestMenuTitle,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../threadPullRequests.ts";
import { parseThreadKey, projectRefCollectionKey, threadKey } from "./entities.ts";
import { createLeadCatchUp } from "./leadCatchUp.ts";
import {
  type LeadMove,
  leadFollows,
  type LeadPlace,
  liveLeads,
  startLeadFollow,
} from "./leadFollow.ts";
import { createLeadCheckIns, type LeadCheckInChoice } from "./leadCheckIn.ts";
import { createLeadConversation, leadMessagesPersistence } from "./leadConversation.ts";
import { createLeadQuickAdd, type QuickAddSource } from "./leadQuickAdd.ts";
import { type EnvironmentThreadShell, presentThreadShell, type ThreadStructure } from "./models.ts";
import { getUserQueuedThreadRuns, resolveActiveThreadRun } from "./threadWorkflows.ts";
import type { LinkedThreadViewTarget } from "./peerLinks.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  provideAtomRuntime,
  runAtomCommand,
} from "./runtime.ts";
import { hasFeatureFlag } from "./server.ts";
import { createEnvironmentSessionAtoms, sessionDeniesScope } from "./session.ts";
import { ThreadCommandQueue, type ThreadShellUpdate } from "./threadCommandQueue.ts";
import { groupWorkflowRuns } from "../workflows.ts";
import { presentPendingBackgroundWork } from "./threadExecution.ts";
import {
  derivePendingThreadRequests,
  type PendingThreadRequests,
  type ThreadPendingUserInput,
} from "./threadRequests.ts";
import type { LeadAsk } from "./leadAsks.ts";
import { snoozedCount, snoozedRequestOf } from "./questionSnooze.ts";
import { type LeadFreshStart, leadFreshStartAt, selectLeadFreshRuns } from "./leadFreshStart.ts";
import { leadAskKind } from "@t3tools/shared/leadAskKind";
import { cardAnswersAtom } from "./cardAnswerState.ts";
import {
  createNeedsYou,
  sameKeys,
  type ThreadStateAtom,
  type UnshownQuestions,
  waitingCount,
  waitingLabel,
} from "./needsYou.ts";
import { leadSpokeUnseen } from "./leadThreadUnread.ts";
import { holdsSmallViewAtom, workShownAtom } from "./leadView.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadRequest,
  shouldRecedeThreadListRow,
} from "./threadStatus.ts";
import { steadyPhaseAtom } from "./storedQuestions.ts";
import { isPreferredRemoteSubagent, normalizeSubagentStatus } from "./threadSubagents.ts";

export { type LeadBriefView, leadBriefView } from "./leadBrief.ts";
export { catchUpOfferLabel } from "./leadCatchUp.ts";
export { type LeadCheckInChoice, leadCheckInLabel } from "./leadCheckIn.ts";
export { LEAD_STARTS_FRESH_LATER, leadFreshStartLabel } from "./leadFreshStart.ts";
export { LEAD_SYNC_SHOW_DELAY_MS, leadSyncStatus } from "./leadConversation.ts";
export {
  checkInMenuId,
  createLeadThreadMenu,
  leadMenuEntries,
  type LeadMenuId,
  withLeadRowEntries,
} from "./leadThreadMenu.ts";
export {
  buildMobileThreadTitleMenu,
  type MobileThreadMenuActionId,
  type MobileThreadMenuEntry,
  type MobileThreadMenuGroup,
  type MobileThreadMenuInput,
  type MobileThreadMenuSection,
} from "./mobileThreadMenu.ts";
export {
  cardDraftsAtom,
  type NeedsYouEntry,
  overviewLabel,
  unshownLabel,
  waitingSinceLabel,
} from "./needsYou.ts";

/**
 * "working" carries on by itself, now or once what it waits for ends; "open" ended its turn, and
 * "ready" did so with nothing left but merging its pull requests.
 */
export type LeadChildState = "needs-you" | "ready" | "working" | "open" | "settled";
export type LeadChildMark = "needs-you" | "ready" | "working" | "waiting" | "failed" | "done";

/** Resolved where it renders, because it joins messages of its own. */
export type LeadChildReason = (resolve: M) => string;

export interface LeadChild {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly state: LeadChildState;
  readonly mark: LeadChildMark;
  /** What a waiting child waits for, or why an open one is not settled. Null when nothing says. */
  readonly reason: LeadChildReason | null;
  /** Which machines must stay on for its answer. On a line of its own, apart from `machine`. */
  readonly needs: LeadChildReason | null;
  /** Greyed out as in the sidebar: busy, settled, or read with nothing new. */
  readonly receded: boolean;
  /** The question the child asks, once its detail has loaded. */
  readonly question: ThreadPendingUserInput | null;
  /** The linked machine it runs on, or null when it runs beside the lead. */
  readonly machine: string | null;
  /** This app is not connected to that machine: it can read the child, not answer it. */
  readonly readOnly: boolean;
  /** The user put it under the lead. It has a life of its own, so stopping the lead spares it. */
  readonly linked: boolean;
}

/** What a row of a lead's list draws. The overview draws its rows the same way. */
export type LeadRowChild = Pick<LeadChild, "title" | "reason" | "receded" | "machine"> &
  Partial<Pick<LeadChild, "needs" | "question" | "readOnly">> & {
    /** Null when there is nothing to open. */
    readonly thread: ScopedThreadRef | null;
    /** Null when nothing is known about what it does now. */
    readonly mark: LeadChildMark | null;
  };

/** A lead another thread can be put under. */
export interface LeadThreadActions {
  readonly toggle: "make" | "stop" | null;
  readonly leads: ReadonlyArray<LeadChoice>;
  readonly canTakeOut: boolean;
  /** Whether a lead continues with a fresh context once it is long. Null for any other thread. */
  readonly startsFresh: boolean | null;
  /** The server has not confirmed the last switch of `startsFresh` yet. */
  readonly savesStartsFresh: boolean;
  /** The choices for how often a lead checks in. Empty for any other thread. */
  readonly checkIns: ReadonlyArray<LeadCheckInChoice>;
}

export const NO_LEAD_ACTIONS: LeadThreadActions = {
  toggle: null,
  leads: [],
  canTakeOut: false,
  startsFresh: null,
  savesStartsFresh: false,
  checkIns: [],
};

export interface LeadChoice {
  readonly ref: ScopedThreadRef;
  readonly title: string;
}

interface RemoteLeadThread {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly shell: OrchestrationV2ThreadShell;
}

const NO_LINKED_THREADS: ReadonlyMap<string, ReadonlyArray<RemoteLeadThread>> = new Map();
const NO_REMOTE_THREADS: ReadonlyMap<ThreadId, ReadonlyArray<RemoteLeadThread>> = new Map();
const noChildren = (): Record<LeadChildState, number> => ({
  "needs-you": 0,
  ready: 0,
  working: 0,
  open: 0,
  settled: 0,
});

const NO_PROJECT_REFS: ReadonlyArray<ScopedProjectRef> = [];
const EMPTY_CHILDREN: ReadonlyArray<LeadChild> = [];

type LeadChildPresentation = Pick<LeadChild, "state" | "mark" | "receded">;

const NEEDS_YOU: LeadChildPresentation = { state: "needs-you", mark: "needs-you", receded: false };
const READY: LeadChildPresentation = { state: "ready", mark: "ready", receded: false };
const WORKING: LeadChildPresentation = { state: "working", mark: "working", receded: true };
const WAITING: LeadChildPresentation = { state: "working", mark: "waiting", receded: true };
const FAILED_TASK: LeadChildPresentation = { state: "open", mark: "failed", receded: false };
const SETTLED: LeadChildPresentation = { state: "settled", mark: "done", receded: true };

/** Where a child is listed and how it looks, by the rules of the sidebar's own rows. */
export function leadChildPresentation(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): LeadChildPresentation {
  if (leadAskKind(thread) !== null) return NEEDS_YOU;
  if (
    thread.activeRunId !== null ||
    thread.status === "queued" ||
    (thread.runningSubagentCount ?? 0) > 0
  ) {
    return WORKING;
  }
  // Before the row is built, because most of a long-lived lead's threads are settled.
  if (thread.settledOverride === "settled") return SETTLED;
  const row = presentThreadShell(environmentId, thread);
  const status = resolveThreadListRowStatus(row);
  if (status === "preparing" || status === "working") return WORKING;
  if (status === "waiting") return WAITING;
  const failed = status === "failed" || status === "limited";
  if (!failed && isReadyToMerge(thread)) return READY;
  return {
    state: "open",
    mark: failed ? "failed" : "done",
    receded: shouldRecedeThreadListRow({
      status,
      isUnread: hasUnseenCompletion(row),
      isWoke: false,
      isActive: false,
      isSelected: false,
    }),
  };
}

type PendingTasks = NonNullable<OrchestrationV2ThreadShell["pendingBackgroundTasks"]>;

/** The checks of a watched pull request, by number: a task's own text is the server's English. */
function awaitedPullRequestLabel(tasks: PendingTasks): Msg | string | null {
  const watched = tasks.find((task) => task.awaited === true && isPullRequestWatchTask(task));
  if (watched === undefined) return null;
  const number = watched.taskId.slice(watched.taskId.lastIndexOf("#") + 1);
  return msg`Waiting on #${{ number }}`;
}

/** What stands between a pull request and its merge, most pressing first. */
const PULL_REQUEST_STEPS = [
  "conflict",
  "failing",
  "changes-requested",
  "draft",
  "pending",
  "in-review",
  "blocked",
  "unknown",
  "approved",
  "passing",
  "ready",
] as const;

interface OpenPullRequest {
  readonly link: ThreadPullRequestLink;
  readonly step: (typeof PULL_REQUEST_STEPS)[number];
}

function pullRequestStep(link: ThreadPullRequestLink, authored: boolean): OpenPullRequest["step"] {
  const { snapshot } = link;
  if (snapshot === null) return "unknown";
  const { checksState = null, reviewDecision = null } = snapshot;
  if (snapshot.mergeability === "conflicting") return "conflict";
  // Also when only an optional check fails: the snapshot does not say which ones are required.
  if (checksState === "failing") return "failing";
  if (reviewDecision === "changes-requested") return "changes-requested";
  if (snapshot.isDraft) return "draft";
  if (checksState === "pending") return "pending";
  if (reviewDecision === "review-required") return "in-review";
  // Such as a required check that never reported, or a branch that must be updated first.
  if (snapshot.mergeAllowed === false) return "blocked";
  if (authored && snapshot.mergeAllowed === true && snapshot.mergeability === "mergeable") {
    return "ready";
  }
  if (checksState === "passing") return "passing";
  return reviewDecision === "approved" ? "approved" : "unknown";
}

const isAuthored = (thread: OrchestrationV2ThreadShell, link: ThreadPullRequestLink): boolean => {
  if (link.source === "created" || link.source === "manual") return true;
  const branch = thread.branchPullRequest && legacyThreadPullRequestKey(thread.branchPullRequest);
  return branch != null && threadPullRequestKeysEqual(link, branch);
};

/**
 * The thread's open pull requests, most pressing first. As when the server settles it, its own go
 * before ones an agent linked in passing or that only share a stack.
 */
export function openPullRequests(
  thread: OrchestrationV2ThreadShell,
): ReadonlyArray<OpenPullRequest> {
  const open = visibleThreadPullRequests(threadPullRequestsOf(thread))
    .filter(({ snapshot }) => snapshot === null || snapshot.state === "open")
    .map((link) => {
      const authored = isAuthored(thread, link);
      const step = pullRequestStep(link, authored);
      // One it only reviews is its business, but not its to merge.
      return { link, step, own: authored || link.reviewTarget === true };
    })
    .sort(
      (left, right) =>
        PULL_REQUEST_STEPS.indexOf(left.step) - PULL_REQUEST_STEPS.indexOf(right.step),
    );
  const own = open.filter((pullRequest) => pullRequest.own);
  return own.length > 0 ? own : open;
}

/** Only on the host's own word that it would merge every one of them now. */
function isReadyToMerge(thread: OrchestrationV2ThreadShell): boolean {
  const open = openPullRequests(thread);
  return open.length > 0 && open.every(({ step }) => step === "ready");
}

function pullRequestReason({ link, step }: OpenPullRequest): Msg | string {
  const pullRequest = linkedPullRequestMenuTitle(link);
  switch (step) {
    case "conflict":
      return msg`${{ pullRequest }} has conflicts`;
    case "failing":
      return msg`${{ pullRequest }} checks failing`;
    case "changes-requested":
      return msg`${{ pullRequest }} changes requested`;
    case "draft":
      return msg`${{ pullRequest }} is a draft`;
    case "pending":
      return msg`${{ pullRequest }} checks running`;
    case "in-review":
      return msg`${{ pullRequest }} in review`;
    case "blocked":
      return msg`${{ pullRequest }} can't merge yet`;
    case "approved":
      return msg`${{ pullRequest }} approved`;
    case "unknown":
      return msg`${{ pullRequest }} open`;
    case "passing":
      return msg`${{ pullRequest }} checks passed`;
    case "ready":
      return link.snapshot?.checksState === "passing"
        ? msg`${{ pullRequest }} checks passed`
        : msg`${{ pullRequest }} has no checks`;
  }
}

const STUCK_STEPS: ReadonlySet<OpenPullRequest["step"]> = new Set([
  "conflict",
  "failing",
  "changes-requested",
  "blocked",
]);

/**
 * Why a thread that ended its turn cannot get further by itself. Null when nothing holds it. A
 * failure holds it also once the user has seen it, unlike in the lists.
 */
export function leadChildBlock(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): LeadChildReason | null {
  const { state, mark } = leadChildPresentation(environmentId, thread);
  if (state !== "open" && state !== "ready") return null;
  const stuck = openPullRequests(thread).find(
    ({ link, step }) => STUCK_STEPS.has(step) && isAuthored(thread, link),
  );
  if (stuck !== undefined) return (resolve) => resolve(pullRequestReason(stuck));
  return mark === "failed" || thread.status === "failed"
    ? (resolve) => resolve(msg({ context: "thread status" })`Failed`)
    : null;
}

/** The thread's last merge, once none of its own pull requests is open any more. */
export function leadChildMerge(
  thread: OrchestrationV2ThreadShell,
): { readonly at: string; readonly reason: LeadChildReason } | null {
  let last: { readonly at: string; readonly link: ThreadPullRequestLink } | null = null;
  for (const link of visibleThreadPullRequests(threadPullRequestsOf(thread))) {
    if (!isAuthored(thread, link)) continue;
    const { snapshot } = link;
    if (snapshot === null || snapshot.state === "open") return null;
    const at = snapshot.state === "merged" ? snapshot.mergedAt : null;
    if (at != null && (last === null || Date.parse(at) > Date.parse(last.at))) last = { at, link };
  }
  if (last === null) return null;
  const { at, link } = last;
  const pullRequest = linkedPullRequestMenuTitle(link);
  return { at, reason: (resolve) => resolve(msg`${{ pullRequest }} merged`) };
}

/** One line for all of them: how many are ready, then what the most pressing one still needs. */
function pullRequestsReason(open: ReadonlyArray<OpenPullRequest>): LeadChildReason | null {
  const [first, ...others] = open;
  if (first === undefined) return null;
  const count = open.length;
  if (count === 1) return (resolve) => resolve(pullRequestReason(first));
  if (first.step === "ready") return (resolve) => resolve(msg`${{ count }} pull requests ready`);
  const ready = others.filter(({ step }) => step === "ready").length;
  return (resolve) =>
    (ready > 0
      ? [resolve(msg`${{ ready }} of ${{ count }} ready`), resolve(pullRequestReason(first))]
      : [resolve(pullRequestReason(first)), resolve(msg`${{ count: others.length }} more open`)]
    ).join(" · ");
}

/** The second line of a child's row, from its shell alone: a lead can have a hundred of them. */
export function leadChildReason(
  thread: OrchestrationV2ThreadShell,
  { state, mark }: LeadChildPresentation,
): LeadChildReason | null {
  const tasks = thread.pendingBackgroundTasks ?? [];
  if (state !== "needs-you" && snoozedRequestOf(thread) !== null) {
    return (resolve) => resolve(msg("Waits for an answer you snoozed"));
  }
  if (mark === "waiting") {
    const watched = awaitedPullRequestLabel(tasks);
    if (watched !== null) return (resolve) => resolve(watched);
    const held = tasks.filter((task) => backgroundWorkHoldsCompletion([task]));
    return (resolve) =>
      presentPendingBackgroundWork(held, resolve)?.title ?? resolve(msg("Waiting"));
  }
  if (state !== "open" && state !== "ready") return null;
  const pullRequests = pullRequestsReason(openPullRequests(thread));
  if (pullRequests !== null) return pullRequests;
  if (mark === "failed") {
    return (resolve) => resolve(msg({ context: "thread status" })`Failed`);
  }
  // Such as a dev server left running. A watched pull request already spoke for itself.
  const running = tasks.filter((task) => !isPullRequestWatchTask(task));
  return (resolve) =>
    presentPendingBackgroundWork(running, resolve)?.title ?? resolve(msg("Nothing open"));
}

/** Whether stopping the lead stops this child: it runs or asks, here, on the lead's behalf. */
export const stopsWithLead = (child: LeadChild): boolean =>
  !child.readOnly && !child.linked && (child.mark === "needs-you" || child.mark === "working");

/** Where the thread list puts leads, by its own scoped keys, beyond what their own rows say. */
export interface LeadPlacements {
  /** Threads under it work and none asks: it waits in Working, unless it has news itself. */
  readonly working: ReadonlySet<string>;
  /** Settled, but a thread under it has asked something since. */
  readonly returning: ReadonlySet<string>;
  /** What leads with news were doing when the list last showed it unread. Kept as long as the app. */
  readonly news: Map<string, string>;
}

export const NO_LEAD_PLACEMENTS: LeadPlacements = {
  working: new Set(),
  returning: new Set(),
  news: new Map(),
};

/** Changes when the lead starts a turn or its user writes, not when somebody reads it. */
const leadMoment = ({ latestRun, latestUserAuthoredMessageAt }: EnvironmentThreadShell) =>
  `${latestRun?.runId} ${latestUserAuthoredMessageAt}`;

/** The thread list's hook: upstream's inbox rules, with leads placed by their threads. */
export function withLeadPlacements<T extends EnvironmentThreadShell, Inbox extends object>(
  { working, returning, news }: LeadPlacements,
  inbox: Inbox & { readonly isWorking: (thread: T) => boolean },
  queuedThreadKeys?: ReadonlySet<string>,
) {
  const keyOf = (thread: T) =>
    scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id });
  return {
    ...inbox,
    // Reading its news does not move a lead: it stays out of Working until its next turn.
    isWorking: (thread: T): boolean => {
      const key = keyOf(thread);
      const standsForNews = () => {
        news.set(key, leadMoment(thread));
        return false;
      };
      if (leadSpokeUnseen(thread)) return standsForNews();
      if (news.get(key) === leadMoment(thread)) return false;
      if (inbox.isWorking(thread)) return true;
      if (!working.has(key)) return false;
      const status = resolveThreadListRowStatus(thread);
      if (hasUnseenCompletion(thread) || status === "failed") return standsForNews();
      return status === "ready" || status === "waiting";
    },
    // Upstream keeps a settled thread with an unsent message out of Settled the same way.
    queuedThreadKeys:
      returning.size === 0
        ? queuedThreadKeys
        : new Set([...(queuedThreadKeys ?? []), ...returning]),
  };
}

const requestedAt = (thread: OrchestrationV2ThreadShell) =>
  DateTime.toEpochMillis(thread.pendingRuntimeRequest?.createdAt ?? thread.updatedAt);

/** The lead's own child threads. A provider's native subagents are part of the lead's hidden work. */
export function leadChildThreads(
  leadId: ThreadId,
  descendants: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return descendants.filter(
    (thread) => thread.lineage.parentThreadId === leadId && !isProviderNativeSubagentThread(thread),
  );
}

const isListed = (thread: OrchestrationV2ThreadShell) =>
  thread.archivedAt === null && thread.deletedAt === null;

type RemoteTask = OrchestrationV2Subagent & {
  readonly remoteChild: NonNullable<OrchestrationV2Subagent["remoteChild"]>;
};

/** Why a thread on another machine does not know yet where its lead went. */
const linkWaitLabel = (
  waits: NonNullable<OrchestrationV2Subagent["remoteChild"]>["waits"],
): LeadChildReason | null => {
  if (waits === undefined) return null;
  const { reason, machine } = waits;
  switch (reason) {
    case "offline":
      return (m) => m(msg`Waiting for ${{ machine }}`);
    case "unlinked":
      return (m) => m(msg`Not linked with ${{ machine }}`);
    case "old":
      return (m) => m(msg`Update T3 Code on ${{ machine }}`);
    case "refused":
      return (m) => m(msg`${{ machine }} does not allow the change`);
  }
};

/** A moved lead hears of what it asked before only through the copy it left behind. */
/** Empty: this app cannot tell all of them. */
const relayLabel = (machines: ReadonlyArray<string>): LeadChildReason =>
  machines.length === 0
    ? (m) => m(msg("Every machine this lead came from must stay on until this is done"))
    : machines.length === 1
      ? (m) => m(msg`${{ machine: machines[0]! }} must stay on until this is done`)
      : (m) =>
          m(
            msg`These machines must stay on until this is done: ${{ machines: machines.join(", ") }}`,
          );

/** One task per linked-machine thread: follow-ups share a thread, and the live one speaks for it. */
function leadRemoteTasks(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
): ReadonlyArray<RemoteTask> {
  const byThread = new Map<string, RemoteTask>();
  for (const task of subagents) {
    if (task.childThreadId !== null || task.remoteChild === undefined) continue;
    const key = threadKey(task.remoteChild);
    const current = byThread.get(key);
    if (current === undefined || isPreferredRemoteSubagent(task, current)) {
      byThread.set(key, { ...task, remoteChild: task.remoteChild });
    }
  }
  return [...byThread.values()];
}

/** What the lead itself does while none of its listed children need the user or work. */
export function leadActivityLabel(
  lead: Pick<EnvironmentThreadShell, "runtime" | "pendingBackgroundTasks"> | null,
): Msg | string {
  const tasks = lead?.pendingBackgroundTasks ?? [];
  // A row cannot see every child, so a pending one counts as work.
  if (lead?.runtime?.status === "running" || tasks.some((task) => task.kind === "subagent")) {
    return msg("Working");
  }
  return (
    awaitedPullRequestLabel(tasks) ??
    (tasks.some((task) => task.awaited === true) ? msg("Waiting") : msg("No threads working"))
  );
}

const reasonText = ({ reason, needs }: LeadChild) => `${reason?.(mSource)}\n${needs?.(mSource)}`;

const sameChild = (left: LeadChild, right: LeadChild | undefined) =>
  right !== undefined &&
  threadKey(left.thread) === threadKey(right.thread) &&
  left.machine === right.machine &&
  left.readOnly === right.readOnly &&
  left.title === right.title &&
  left.state === right.state &&
  left.mark === right.mark &&
  reasonText(left) === reasonText(right) &&
  left.receded === right.receded &&
  left.linked === right.linked &&
  left.question === right.question;

/**
 * What a lead's list row and its own bar say: what needs the user first, then what is at work.
 * Whether it needs the user comes from the same row its status does, so they cannot contradict.
 */
export function leadStatus(
  counts: Record<LeadChildState, number>,
  leadActivity: Msg | string,
  row: Parameters<typeof resolveThreadRequest>[0] | null,
): { readonly needsYou: boolean; readonly label: Msg | string } {
  const { "needs-you": needsYou, working } = counts;
  if (row !== null && resolveThreadRequest(row) !== null) {
    return {
      needsYou: true,
      label: needsYou === 0 ? msg("Needs you") : waitingLabel(needsYou),
    };
  }
  return {
    needsYou: false,
    label:
      working === 1
        ? msg("1 thread working")
        : working > 1
          ? msg`${{ count: working }} threads working`
          : leadActivity,
  };
}

/** One number or word of the bar, with the separator before it, so a client can drop it whole. */
export interface LeadBarPart {
  readonly key: "needs-you" | "working" | "active" | "activity" | "total";
  readonly text: string;
}

/**
 * The bar over a lead's list. What needs the user counts questions, like the lead's row and the
 * list of all that waits. The rest counts the rows below, settled ones only in the total. `spoken`
 * says the same to a screen reader.
 */
export function leadBarSummary(
  rows: ReadonlyArray<Pick<LeadChild, "state">>,
  /** From `countsAtom`. */
  needsYou: number,
  lead: EnvironmentThreadShell | null,
  m: M,
): { readonly parts: ReadonlyArray<LeadBarPart>; readonly spoken: string } {
  const counts = noChildren();
  for (const { state } of rows) counts[state] += 1;
  const { working } = counts;
  const active = counts.ready + counts.open;
  const total = rows.length;
  const said: Array<LeadBarPart & { readonly spoken: string }> = [];
  const say = (key: LeadBarPart["key"], label: Msg | string, spoken = label) =>
    said.push({
      key,
      text: `${said.length === 0 ? "" : " · "}${m(label)}`,
      spoken: m(spoken),
    });

  if (total === 0) say("activity", msg("No threads yet"));
  if (needsYou > 0) {
    say(
      "needs-you",
      msg({
        context: "lead bar on a narrow phone, keep it short",
      })`${plural({ count: needsYou }, { one: part`${{ count: needsYou }} needs you`, other: part`${{ count: needsYou }} need you` })}`,
      waitingLabel(needsYou),
    );
  } else if (lead !== null && resolveThreadRequest(lead) !== null) {
    say("needs-you", msg("Needs you"));
  }
  // Both plural branches read the same in English, but not in every language.
  if (working > 0) {
    say(
      "working",
      msg({
        context: "lead bar on a narrow phone, keep it short",
      })`${plural({ count: working }, { one: part`${{ count: working }} working`, other: part`${{ count: working }} working` })}`,
      working === 1 ? msg("1 thread working") : msg`${{ count: working }} threads working`,
    );
  }
  if (active > 0) {
    say(
      "active",
      msg({
        context: "lead bar on a narrow phone, keep it short",
      })`${plural({ count: active }, { one: part`${{ count: active }} active`, other: part`${{ count: active }} active` })}`,
      msg`${plural({ count: active }, { one: part`${{ count: active }} thread active`, other: part`${{ count: active }} threads active` })}`,
    );
  }
  if (said.length === 0) say("activity", leadActivityLabel(lead));
  if (total > 0) {
    said.push({
      key: "total",
      // After a number of questions, "/ 2" would read as the whole of them.
      text:
        needsYou > 0
          ? ` · ${m(msg`${plural({ count: total }, { one: part`${{ count: total }} thread`, other: part`${{ count: total }} threads` })}`)}`
          : ` / ${total}`,
      spoken: m(
        msg`${plural({ count: total }, { one: part`${{ count: total }} thread in total`, other: part`${{ count: total }} threads in total` })}`,
      ),
    });
  }
  return { parts: said, spoken: said.map(({ spoken }) => spoken).join(", ") };
}

export const LEAD_CHILD_GROUPS: ReadonlyArray<{
  readonly state: LeadChildState;
  readonly label: Msg | string;
}> = [
  { state: "needs-you", label: msg("Needs you") },
  { state: "ready", label: msg("Ready to merge") },
  { state: "working", label: msg("Working") },
  { state: "open", label: msg({ context: "lead thread list section" })`Active` },
  { state: "settled", label: msg({ context: "thread list section" })`Settled` },
];

/** What the pager above a lead's composer shows: a question, or a wait that has none to show. */
export interface LeadCard {
  readonly id: string;
  readonly thread: ScopedThreadRef;
  readonly title: string;
  /** The machine of the thread that asks, or null when it runs beside the lead. */
  readonly machine: string | null;
  /** Asked by the open thread itself, so it needs neither a name nor a way there. */
  readonly own: boolean;
  readonly question: ThreadPendingUserInput | null;
  /** What only the user can end, when there is no question to answer here. */
  readonly waitsFor: string | null;
  /** The runs on that machine that wait for the user, newest first. */
  readonly workflows: ReadonlyArray<{ readonly runId: string; readonly title: string }>;
  /** Questions of the thread that cannot be shown here, and why. */
  readonly unshown?: UnshownQuestions | undefined;
}

const NO_CARDS: ReadonlyArray<LeadCard> = [];

/** The card to show, with the ids its pager steps to. */
export function leadCardPage(cards: ReadonlyArray<LeadCard>, selectedId: string | null) {
  if (cards.length === 0) return null;
  const index = Math.max(
    0,
    cards.findIndex((card) => card.id === selectedId),
  );
  const at = (offset: number) => cards[(index + offset + cards.length) % cards.length]!.id;
  // One card can stand for several questions, and the bar above counts those.
  const questionsIn = (some: ReadonlyArray<LeadCard>) =>
    some.reduce((sum, { unshown }) => sum + (unshown?.count ?? 1), 0);
  const first = questionsIn(cards.slice(0, index)) + 1;
  const last = questionsIn(cards.slice(0, index + 1));
  return {
    card: cards[index]!,
    position: first === last ? first : `${first}–${last}`,
    count: questionsIn(cards),
    hasOthers: cards.length > 1,
    previousId: at(-1),
    nextId: at(1),
  };
}

const askRef = ({
  environmentId,
  thread,
}: Pick<LeadAsk, "environmentId" | "thread">): ScopedThreadRef => ({
  environmentId,
  threadId: thread.id,
});

const MAX_WORKFLOWS = 3;
const NO_WORKFLOWS: LeadCard["workflows"] = [];

/** A run does not record who started it, so this names what waits on the machine, not whose it is. */
const waitingWorkflows = (
  live: { readonly result: AsyncResult.AsyncResult<WorkflowRunsSnapshot, unknown> } | undefined,
): LeadCard["workflows"] => {
  const snapshot = live === undefined ? null : AsyncResult.getOrElse(live.result, () => null);
  return snapshot === null
    ? NO_WORKFLOWS
    : groupWorkflowRuns([], snapshot.runs, snapshot.questions)
        .needsYou.slice(0, MAX_WORKFLOWS)
        .map(({ run }) => ({ runId: run.runId, title: run.title }));
};

const selectRuntimeRequests = (structure: LeadThreadStructure | null) =>
  structure?.runtimeRequests ?? null;

const questionsOf = (requests: PendingThreadRequests | null) => [
  ...(requests?.userCards ?? []),
  ...(requests?.userInputs ?? []),
];
const firstQuestion = (requests: PendingThreadRequests | null) => questionsOf(requests)[0] ?? null;

const leadTagCommand = (
  input: Omit<Extract<OrchestrationV2Command, { readonly type: "thread.tag.set" }>, "type">,
) => ({ type: "thread.tag.set", ...input }) satisfies OrchestrationV2Command;

const withTag =
  (tag: string, tagged: boolean): ThreadShellUpdate =>
  (thread) => {
    const others = (thread.tags ?? []).filter((other) => other !== tag);
    return { ...thread, tags: tagged ? [...others, tag] : others };
  };

const leadCreateCommand = (
  input: Pick<
    Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    "commandId" | "threadId" | "projectId" | "modelSelection" | "runtimeMode"
  > & { readonly creationSource: OrchestrationV2CreationSource },
) =>
  ({
    type: "thread.create",
    commandId: input.commandId,
    createdBy: "user",
    creationSource: input.creationSource,
    threadId: input.threadId,
    projectId: input.projectId,
    // Upstream names a thread after its first message only while it still has this exact title.
    // oxlint-disable-next-line t3code/no-untranslated-copy -- a stored sentinel, replaced before the user reads it
    title: "New thread",
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  }) satisfies OrchestrationV2Command;

interface LeadQueuedRun {
  readonly message?:
    | {
        readonly createdBy: string;
        readonly scheduledTaskId?: string | undefined;
      }
    | undefined;
}

/** Schedules send in the user's name. A message that has not loaded yet counts as the user's. */
const isQueuedByUser = ({ message }: LeadQueuedRun) =>
  message === undefined || (message.createdBy === "user" && message.scheduledTaskId === undefined);

/** The queue as a lead's view shows it: only the user's own messages. Delivery is not affected. */
export function leadQueue<Queue extends { readonly queuedRuns: ReadonlyArray<LeadQueuedRun> }>(
  queue: Queue,
  view: "all" | "idle" | "working",
): Queue;
export function leadQueue<Queue extends { readonly queuedRuns: ReadonlyArray<LeadQueuedRun> }>(
  queue: Queue | null,
  view: "all" | "idle" | "working",
): Queue | null;
export function leadQueue<Queue extends { readonly queuedRuns: ReadonlyArray<LeadQueuedRun> }>(
  queue: Queue | null,
  view: "all" | "idle" | "working",
): Queue | null {
  return queue === null || view === "all"
    ? queue
    : { ...queue, queuedRuns: queue.queuedRuns.filter(isQueuedByUser) };
}

type LeadQueueSource = Pick<ThreadStructure, "runs" | "messages"> & {
  readonly thread?: ThreadStructure["thread"];
};
type LeadThreadStructure = Pick<ThreadStructure, "runs" | "messages" | "runtimeRequests"> & {
  readonly thread?: ThreadStructure["thread"];
};

interface LeadQueueFacts {
  readonly held: boolean;
  readonly hasUserMessage: boolean;
  /** In the queue of a client, but left out of a lead's view. */
  readonly hidden: number;
  /** Everything not from the user, also the child results no client lists. */
  readonly waiting: number;
  readonly oldestAt: number;
  /** When the last turn ended. Null while one is active. */
  readonly idleSince: number | null;
}

const EMPTY_LEAD_QUEUE: LeadQueueFacts = {
  held: false,
  hasUserMessage: false,
  hidden: 0,
  waiting: 0,
  oldestAt: 0,
  idleSince: null,
};

function selectLeadQueue(structure: LeadQueueSource | null): LeadQueueFacts {
  const queued = structure?.runs.filter((run) => run.status === "queued") ?? [];
  if (structure === null || queued.length === 0) return EMPTY_LEAD_QUEUE;
  const messages = new Map(structure.messages.map((message) => [message.id, message]));
  const updates = queued.filter(
    (run) => !isQueuedByUser({ message: messages.get(run.userMessageId) }),
  );
  const listed = new Set(
    getUserQueuedThreadRuns({
      ...structure,
      thread: structure.thread ?? ({ captain: null } as ThreadStructure["thread"]),
    }),
  );
  return {
    held: queued.some((run) => run.queueHeld === true),
    hasUserMessage: updates.length < queued.length,
    hidden: updates.filter((run) => listed.has(run)).length,
    waiting: updates.length,
    oldestAt: Math.min(...updates.map((run) => DateTime.toEpochMillis(run.requestedAt))),
    idleSince:
      resolveActiveThreadRun(structure) !== null
        ? null
        : Math.max(
            0,
            ...structure.runs.map((run) =>
              run.completedAt === null ? 0 : DateTime.toEpochMillis(run.completedAt),
            ),
          ),
  };
}

export type LeadUpdates =
  | { readonly kind: "held" }
  | {
      readonly kind: "stuck";
      readonly count: number;
      readonly since: number;
      /** Only an idle lead: a running turn would have to be interrupted for some of them. */
      readonly canDeliver: boolean;
    };

const STUCK_AFTER_MS = 10 * 60_000;
/** An idle lead starts the next one at once, and holds grouped ones back for two minutes. */
const STUCK_WHILE_IDLE_AFTER_MS = 3 * 60_000;

function leadUpdatesAt(
  queue: LeadQueueFacts,
  now: number,
): { readonly updates: LeadUpdates | null; readonly checkAt: number | null } {
  if (queue.held) {
    return { updates: queue.hasUserMessage ? null : { kind: "held" }, checkAt: null };
  }
  if (queue.waiting === 0) return { updates: null, checkAt: null };
  const { oldestAt, idleSince } = queue;
  const stuckAt = Math.min(
    oldestAt + STUCK_AFTER_MS,
    idleSince === null ? Infinity : Math.max(oldestAt, idleSince) + STUCK_WHILE_IDLE_AFTER_MS,
  );
  if (now < stuckAt) return { updates: null, checkAt: stuckAt };
  return {
    updates: {
      kind: "stuck",
      count: queue.waiting,
      since: oldestAt,
      canDeliver: idleSince !== null,
    },
    checkAt: null,
  };
}

export const leadUpdatesLabel = (
  updates: LeadUpdates,
  formatTime: (at: number) => string,
): Msg | string =>
  updates.kind === "held"
    ? msg("Updates from threads are on hold")
    : msg`${plural(
        { count: updates.count },
        {
          one: part`${{ count: updates.count }} update waiting since ${{ time: formatTime(updates.since) }}`,
          other: part`${{ count: updates.count }} updates waiting since ${{ time: formatTime(updates.since) }}`,
        },
      )}`;

export function createLeadThreadAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | ThreadCommandQueue | R, E>,
  input: {
    readonly serverConfigsAtom: Atom.Atom<
      ReadonlyMap<EnvironmentId, Pick<ServerConfig, "featureFlags" | "environment">>
    >;
    readonly snapshotAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
    readonly descendantSubagentsAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
    readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
    /** The same for the thread that is open, which can know more than the list. */
    readonly ownRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
    /** The load of a thread, which starts over when this is refreshed. */
    readonly threadStateAtom: ThreadStateAtom;
    readonly connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
    /** Who under a lead needs the user, as its row in a thread list says it. */
    readonly leadAsksAtom: (lead: ScopedThreadRef) => Atom.Atom<ReadonlyArray<LeadAsk>>;
    /** The same for what the user put away until later. */
    readonly snoozedLeadAsksAtom: (lead: ScopedThreadRef) => Atom.Atom<ReadonlyArray<LeadAsk>>;
    readonly snoozedRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
    /** What a machine's workflows wait for. Read only while a thread waits without a card. */
    readonly workflowsLiveAcross: (
      environmentIdsKey: string,
    ) => Atom.Atom<
      ReadonlyArray<{ readonly result: AsyncResult.AsyncResult<WorkflowRunsSnapshot, unknown> }>
    >;
    /** The tasks the lead started, from its own detail. */
    readonly subagentsAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<{ readonly subagents: ReadonlyArray<OrchestrationV2Subagent> } | null>;
    /** A thread's row, with what its own subagents ask rolled up. */
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
    /** What the thread's timeline has loaded. */
    readonly structureValueAtom: <A>(
      ref: ScopedThreadRef,
      select: (structure: LeadThreadStructure | null) => A,
    ) => Atom.Atom<A>;
    readonly visibleTurnItemsAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>;
    /** A linked machine's thread, read through the lead's machine. */
    readonly linkedThreadViewAtom: (
      target: LinkedThreadViewTarget,
    ) => Atom.Atom<AsyncResult.AsyncResult<LinkedThreadView, unknown>>;
    readonly scheduledTasksLive: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: Record<string, never>;
    }) => Atom.Atom<AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>>;
  },
) {
  const phaseAtom = steadyPhaseAtom(input.connectionPhaseAtom);
  const enabledAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      hasFeatureFlag(get(input.serverConfigsAtom).get(environmentId), "leadThreads"),
    ),
  );

  // One set per environment, so a list of rows does not search the threads once per row.
  const leadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlySet<ThreadId> => {
      if (!get(enabledAtom(environmentId))) return new Set();
      const threads = get(input.snapshotAtom(environmentId))?.threads ?? [];
      return new Set(threads.filter(isLeadThread).map((thread) => thread.id));
    }).pipe(
      Atom.withEquality<ReadonlySet<ThreadId>>(
        (left, right) => left.size === right.size && [...left].every((id) => right.has(id)),
      ),
    ),
  );

  const briefAtom = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "lead-brief",
    tag: LEAD_THREAD_WS_METHODS.leadThreadBrief,
    staleTimeMs: 5_000,
    // A new brief comes with a new turn.
    refreshTrigger: ({ environmentId, input: { threadId } }) =>
      Atom.make((get) => {
        const shell = get(input.threadShellAtom({ environmentId, threadId }));
        return shell?.latestRun?.runId ?? null;
      }),
  });

  const isLeadFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => get(leadIdsAtom(ref.environmentId)).has(ref.threadId));
  });

  // Threads on other connected machines, by the lead here that delegated them.
  const remoteThreadsAtom = Atom.family((leadEnvironmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, ReadonlyArray<RemoteLeadThread>> => {
      const leads = get(leadIdsAtom(leadEnvironmentId));
      if (leads.size === 0) return NO_REMOTE_THREADS;
      const byLead = new Map<ThreadId, Array<RemoteLeadThread>>();
      for (const [environmentId, config] of get(input.serverConfigsAtom)) {
        if (environmentId === leadEnvironmentId) continue;
        if (!needsYou.isReached(get, environmentId)) continue;
        for (const shell of get(input.snapshotAtom(environmentId))?.threads ?? []) {
          const from = shell.delegatedFrom;
          if (from?.environmentId !== leadEnvironmentId || !leads.has(from.threadId)) continue;
          const remote = { environmentId, machine: config.environment.label, shell };
          const threads = byLead.get(from.threadId);
          if (threads === undefined) byLead.set(from.threadId, [remote]);
          else threads.push(remote);
        }
      }
      return byLead;
    }),
  );

  // Threads the user put under a lead, on any connected machine, by the lead's tag.
  const linkedThreadsAtom = Atom.make(
    (get): ReadonlyMap<string, ReadonlyArray<RemoteLeadThread>> => {
      let byTag: Map<string, Array<RemoteLeadThread>> | undefined;
      for (const [environmentId, config] of get(input.serverConfigsAtom)) {
        if (!needsYou.isReached(get, environmentId)) continue;
        for (const shell of get(input.snapshotAtom(environmentId))?.threads ?? []) {
          const tag = ledByTagOf(shell);
          if (tag === null) continue;
          byTag ??= new Map();
          const linked = { environmentId, machine: config.environment.label, shell };
          const threads = byTag.get(tag);
          if (threads === undefined) byTag.set(tag, [linked]);
          else threads.push(linked);
        }
      }
      return byTag ?? NO_LINKED_THREADS;
    },
  );

  const placesAtom = Atom.make((get) =>
    [...get(input.serverConfigsAtom)].flatMap(([environmentId, config]): Array<LeadPlace> => {
      const threads = get(input.snapshotAtom(environmentId))?.threads;
      const connected = get(phaseAtom(environmentId)) === "connected";
      return threads === undefined
        ? []
        : [{ environmentId, machine: config.environment.label, connected, threads }];
    }),
  );
  // Threads the user put under a lead that still name its old place.
  const followsAtom = Atom.map(placesAtom, leadFollows);
  const followMovesAtom = Atom.map(followsAtom, ({ moves }) => moves).pipe(
    Atom.withEquality<ReadonlyArray<LeadMove>>(
      (left, right) => JSON.stringify(left) === JSON.stringify(right),
    ),
  );

  /** The threads a lead's row and list both show, each once. */
  const listedThreads = (get: Atom.AtomContext, lead: ScopedThreadRef) => {
    const linkedByTag = get(linkedThreadsAtom);
    // A thread also asks for those that work for it.
    const asking = new Set(get(input.leadAsksAtom(lead)).map(({ via }) => via));
    const seen = new Set([threadKey(lead)]);
    const listed: Array<{
      readonly thread: ScopedThreadRef;
      readonly machine: string | null;
      readonly shell: OrchestrationV2ThreadShell;
      readonly linked: boolean;
      readonly presentation: LeadChildPresentation;
      readonly waitsFor: string | null;
    }> = [];
    const add = (
      environmentId: EnvironmentId,
      machine: string,
      shell: OrchestrationV2ThreadShell,
      linked: boolean,
      waitsFor: string | null = null,
    ) => {
      const thread = { environmentId, threadId: shell.id };
      const key = threadKey(thread);
      if (seen.has(key)) return;
      seen.add(key);
      if (!isListed(shell)) return;
      listed.push({
        thread,
        machine: environmentId === lead.environmentId ? null : machine,
        shell,
        linked,
        presentation: asking.has(key) ? NEEDS_YOU : leadChildPresentation(environmentId, shell),
        waitsFor,
      });
    };
    for (const { environmentId, machine, shell } of linkedByTag.get(ledByTag(lead.threadId)) ??
      []) {
      add(environmentId, machine, shell, true);
    }
    for (const { environmentId, machine, shell, waitsFor } of get(followsAtom).late.get(
      threadKey(lead),
    ) ?? []) {
      add(environmentId, machine, shell, true, waitsFor);
    }
    for (const shell of leadChildThreads(lead.threadId, get(input.descendantSubagentsAtom(lead)))) {
      add(lead.environmentId, "", shell, false);
    }
    for (const { environmentId, machine, shell } of get(remoteThreadsAtom(lead.environmentId)).get(
      lead.threadId,
    ) ?? []) {
      add(environmentId, machine, shell, false);
    }
    return { listed, seen };
  };

  /** The leads on one machine that the user still works with. */
  const openLeads = (get: Atom.AtomContext, environmentId: EnvironmentId) => {
    const leads = get(leadIdsAtom(environmentId));
    if (leads.size === 0) return [];
    return (get(input.snapshotAtom(environmentId))?.threads ?? []).filter(
      (shell) => leads.has(shell.id) && isListed(shell) && shell.settledOverride !== "settled",
    );
  };

  // Machines that cannot be reached count too: a message for them waits on this device.
  const { sessionStateAtom } = createEnvironmentSessionAtoms(runtime);
  const quickAdd = createLeadQuickAdd({
    connectedAtom: (environmentId) =>
      Atom.map(phaseAtom(environmentId), (phase) => phase === "connected"),
    sourcesAtom: Atom.make((get): ReadonlyArray<QuickAddSource> =>
      [...get(input.serverConfigsAtom)].flatMap(([environmentId, { environment }]) => {
        const leads = openLeads(get, environmentId);
        if (leads.length === 0) return [];
        const session = get(sessionStateAtom(environmentId));
        if (sessionDeniesScope(session, AuthOrchestrationOperateScope)) return [];
        return leads.map((shell) => ({ environmentId, machine: environment.label, shell }));
      }),
    ),
  });

  // Every lead a thread can be put under, most recently used first.
  const leadChoicesAtom = Atom.make((get): ReadonlyArray<LeadChoice> => {
    const choices: Array<LeadChoice & { readonly at: number }> = [];
    for (const [environmentId] of get(input.serverConfigsAtom)) {
      if (get(phaseAtom(environmentId)) !== "connected") continue;
      for (const shell of openLeads(get, environmentId)) {
        choices.push({
          ref: { environmentId, threadId: shell.id },
          title: shell.title,
          at: DateTime.toEpochMillis(shell.updatedAt),
        });
      }
    }
    return choices.sort((left, right) => right.at - left.at);
  }).pipe(
    Atom.withEquality<ReadonlyArray<LeadChoice>>(
      (left, right) =>
        left.length === right.length &&
        left.every(
          (choice, index) =>
            threadKey(choice.ref) === threadKey(right[index]!.ref) &&
            choice.title === right[index]!.title,
        ),
    ),
  );

  const checkIns = createLeadCheckIns(runtime, {
    isLeadAtom: isLeadFamily,
    snapshotAtom: input.snapshotAtom,
    scheduledTasksAtom: (environmentId) => input.scheduledTasksLive({ environmentId, input: {} }),
  });

  /** Where a thread can go: the other leads, and the one it is under now. */
  const placementFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const tag = get(ledByFamily(key));
      const own = ledByTag(parseThreadKey(key).threadId);
      return {
        tag,
        choices: get(leadChoicesAtom)
          .filter((lead) => threadKey(lead.ref) !== key)
          // Two leads under each other would each hide where the other belongs.
          .filter((lead) => get(ledByFamily(threadKey(lead.ref))) !== own)
          .map((lead) => ({ ...lead, current: ledByTag(lead.ref.threadId) === tag })),
      };
    }),
  );

  /** The tag of the lead the user put this thread under. */
  const ledByFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const thread = get(input.snapshotAtom(ref.environmentId))?.threads.find(
        (candidate) => candidate.id === ref.threadId,
      );
      return thread === undefined ? null : ledByTagOf(thread);
    });
  });

  const savesStartsFreshFamily = Atom.family((_key: string) => Atom.keepAlive(Atom.make(false)));

  /** What the menus and the command palette offer on a thread. */
  const actionsFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): LeadThreadActions => {
      const shell = get(input.threadShellAtom(ref));
      if (shell === null || !get(enabledAtom(ref.environmentId))) return NO_LEAD_ACTIONS;
      const placement = get(placementFamily(key));
      // A child answers to its lead, so only a listed thread can become or join one.
      // Captains and threads managed by a captain stay isolated from leads.
      const listed = shell.lineage.relationshipToParent !== "subagent";
      const inCaptain = isInCaptainSystem(shell);
      return {
        toggle: !listed ? null : get(isLeadFamily(key)) ? "stop" : inCaptain ? null : "make",
        leads: listed && !inCaptain ? placement.choices.filter((lead) => !lead.current) : [],
        canTakeOut: placement.tag !== null,
        // A client's own shell has no tags.
        startsFresh: get(isLeadFamily(key)) ? mayStartFresh(shell.source) : null,
        savesStartsFresh: get(savesStartsFreshFamily(key)),
        checkIns: get(checkIns.choicesAtom(key)),
      };
    }).pipe(
      Atom.withEquality<LeadThreadActions>(
        (left, right) =>
          left.toggle === right.toggle &&
          left.canTakeOut === right.canTakeOut &&
          left.startsFresh === right.startsFresh &&
          left.savesStartsFresh === right.savesStartsFresh &&
          left.checkIns.length === right.checkIns.length &&
          left.checkIns.every(({ current }, index) => current === right.checkIns[index]!.current) &&
          left.leads.length === right.leads.length &&
          // In any order: working leads overtake each other all the time, and every row's menu
          // follows this.
          left.leads.every(({ ref, title }) =>
            right.leads.some(
              (lead) => lead.title === title && threadKey(lead.ref) === threadKey(ref),
            ),
          ),
      ),
    );
  });

  /**
   * The machines that pass on the result of a task a lead brought along. A copy left behind tells
   * only the next one, so each since the task began is needed. Empty when one is not seen here.
   */
  const relayMachines = (
    get: Atom.AtomContext,
    lead: ScopedThreadRef,
    began: number,
  ): ReadonlyArray<string> => {
    const configs = get(input.serverConfigsAtom);
    const machines = new Set<string>();
    const passed = new Set([threadKey(lead)]);
    let from = get(input.threadShellAtom(lead))?.movedFrom;
    while (from !== undefined && !passed.has(threadKey(from))) {
      const copy = get(input.threadShellAtom(from));
      const machine = configs.get(from.environmentId)?.environment.label;
      if (copy === null || machine === undefined) return [];
      passed.add(threadKey(from));
      if (from.environmentId !== lead.environmentId) machines.add(machine);
      if (began >= Date.parse(copy.createdAt)) break;
      from = copy.movedFrom;
    }
    return [...machines];
  };

  const childrenFamily = Atom.family((key: string) => {
    const lead = parseThreadKey(key);
    return Atom.make((get): ReadonlyArray<LeadChild> => {
      if (!get(isLeadFamily(key))) return EMPTY_CHILDREN;
      const { listed, seen } = listedThreads(get, lead);
      const asks = get(input.leadAsksAtom(lead));
      const rows: Array<{ readonly at: number; readonly child: LeadChild }> = [];
      const subagents = get(input.subagentsAtom(lead))?.subagents ?? [];
      /** By thread, when the first of its open tasks that a copy left behind passes on began. */
      const relayed = new Map<string, number>();
      for (const { remoteChild, result, startedAt } of subagents) {
        if (remoteChild?.relayed !== true || result !== null) continue;
        const thread = threadKey(remoteChild);
        const began = startedAt === null ? 0 : DateTime.toEpochMillis(startedAt);
        relayed.set(thread, Math.min(began, relayed.get(thread) ?? began));
      }
      const relayOf = (thread: ScopedThreadRef) => {
        const began = relayed.get(threadKey(thread));
        return began === undefined ? null : relayLabel(relayMachines(get, lead, began));
      };
      for (const { thread, machine, shell, linked, presentation, waitsFor } of listed) {
        // Only a thread that asks something needs a detail subscription.
        const ask = asks.find(({ via, kind }) => via === threadKey(thread) && kind === "question");
        const question =
          ask === undefined ? null : firstQuestion(get(input.pendingRequestsAtom(askRef(ask))));
        rows.push({
          at: requestedAt(shell),
          child: {
            thread,
            title: shell.title,
            ...presentation,
            reason:
              waitsFor !== null
                ? linkWaitLabel({ reason: "offline", machine: waitsFor })
                : leadChildReason(shell, presentation),
            needs: waitsFor === null ? relayOf(thread) : null,
            question,
            machine,
            readOnly: false,
            linked,
          },
        });
      }
      // The lead's own record of the tasks it sent away covers machines this app is not connected to.
      for (const task of leadRemoteTasks(subagents)) {
        const { environmentId, threadId, label, title } = task.remoteChild;
        const thread = { environmentId, threadId };
        if (seen.has(threadKey(thread))) continue;
        const readOnly = !needsYou.isReached(get, environmentId);
        const working = isOrchestrationV2WorkActive(normalizeSubagentStatus(task.status));
        // Reading the thread over the link holds a stream open, so only for one still at work.
        const projection =
          readOnly && working
            ? AsyncResult.getOrElse(
                get(
                  input.linkedThreadViewAtom({
                    environmentId: lead.environmentId,
                    input: thread,
                  }),
                ),
                () => null,
              )?.thread.projection
            : null;
        const requests = projection ? derivePendingThreadRequests(projection) : null;
        const question = firstQuestion(requests);
        const asks = question !== null || (requests?.approvals.length ?? 0) > 0;
        rows.push({
          at: DateTime.toEpochMillis(task.startedAt ?? task.updatedAt),
          child: {
            thread,
            title: task.title ?? title ?? projection?.thread.title ?? label,
            // The lead's record does not say whether a finished thread settled over there.
            ...(asks
              ? NEEDS_YOU
              : working
                ? WORKING
                : task.status === "failed"
                  ? FAILED_TASK
                  : SETTLED),
            reason: linkWaitLabel(task.remoteChild.waits),
            needs: linkWaitLabel(task.remoteChild.waits) === null ? relayOf(thread) : null,
            question,
            machine: label,
            readOnly,
            linked: false,
          },
        });
      }
      return rows.sort((left, right) => left.at - right.at).map(({ child }) => child);
    }).pipe(
      Atom.withEquality<ReadonlyArray<LeadChild>>(
        (left, right) =>
          left.length === right.length &&
          left.every((child, index) => sameChild(child, right[index])),
      ),
    );
  });

  /** What a thread waits for, as a card. Names its machine unless that is where `beside` is. */
  const askCard = (
    get: Atom.AtomContext,
    ask: Pick<LeadAsk, "environmentId" | "thread" | "kind">,
    question: ThreadPendingUserInput | null,
    beside: EnvironmentId | null,
  ): LeadCard => {
    const thread = askRef(ask);
    const { environmentId } = thread;
    const isAction = ask.kind === "action";
    const waits = (ask.thread.pendingBackgroundTasks ?? []).find(
      ({ needsUserAction }) => needsUserAction === true,
    );
    return {
      id: question?.requestId ?? `wait:${threadKey(thread)}`,
      thread,
      title: ask.thread.title,
      machine:
        environmentId === beside
          ? null
          : (get(input.serverConfigsAtom).get(environmentId)?.environment.label ?? null),
      own: false,
      question,
      waitsFor: isAction ? (waits?.description ?? null) : null,
      workflows: isAction
        ? waitingWorkflows(get(input.workflowsLiveAcross(JSON.stringify([environmentId])))[0])
        : NO_WORKFLOWS,
    };
  };

  const requestState = (
    get: Atom.AtomContext,
    ask: Pick<LeadAsk, "environmentId" | "thread">,
    requestId: string,
  ) => {
    const request = get(input.structureValueAtom(askRef(ask), selectRuntimeRequests))?.find(
      ({ id }) => id === requestId,
    );
    return request === undefined ? null : request.status === "pending" ? "pending" : "over";
  };
  /** Its detail can say so a moment before its row does. */
  const isAnswered = (get: Atom.AtomContext, ask: Pick<LeadAsk, "environmentId" | "thread">) => {
    const requestId = ask.thread.pendingRuntimeRequest?.id;
    if (requestId === undefined) return false;
    return (
      get(cardAnswersAtom).answered.has(requestId) || requestState(get, ask, requestId) === "over"
    );
  };

  /** The cards above a thread's composer: its own, and on a lead those of everything under it. */
  const cardsFamily = Atom.family((key: string) => {
    const lead = parseThreadKey(key);
    return Atom.make((get): ReadonlyArray<LeadCard> => {
      const cards: Array<LeadCard> = (get(input.ownRequestsAtom(lead))?.userCards ?? []).map(
        (question) => ({
          id: question.requestId,
          thread: lead,
          title: "",
          machine: null,
          own: true,
          question,
          waitsFor: null,
          workflows: NO_WORKFLOWS,
        }),
      );
      if (get(isLeadFamily(key))) {
        for (const ask of get(input.leadAsksAtom(lead))) {
          // Approvals have cards of their own above the composer, except past another lead.
          if (ask.kind === "approval" && !ask.pastLead) continue;
          if (!needsYou.isReached(get, ask.environmentId)) continue;
          const wait = askCard(get, ask, null, lead.environmentId);
          if (ask.kind !== "question") {
            if (!isAnswered(get, ask)) cards.push(wait);
            continue;
          }
          const requests = get(input.pendingRequestsAtom(askRef(ask)));
          for (const question of questionsOf(requests)) {
            cards.push(askCard(get, ask, question, lead.environmentId));
          }
          // While some are on the way, a moment without a card beats one that changes.
          const { unshown, waits } = needsYou.missingOf(get, ask, requests);
          if (unshown !== null) cards.push({ ...wait, id: `unshown:${wait.id}`, unshown });
          if (waits) cards.push(wait);
        }
      }
      return cards.length === 0 ? NO_CARDS : cards;
    }).pipe(
      Atom.withEquality<ReadonlyArray<LeadCard>>(
        (left, right) =>
          left.length === right.length &&
          left.every((card, index) => {
            const other = right[index]!;
            return (
              card.id === other.id &&
              card.question === other.question &&
              card.title === other.title &&
              card.machine === other.machine &&
              card.waitsFor === other.waitsFor &&
              card.unshown?.reason === other.unshown?.reason &&
              card.unshown?.count === other.unshown?.count &&
              card.workflows.length === other.workflows.length &&
              card.workflows.every(
                ({ runId, title }, at) =>
                  runId === other.workflows[at]!.runId && title === other.workflows[at]!.title,
              )
            );
          }),
      ),
    );
  });

  const needsYou = createNeedsYou({
    serverConfigsAtom: input.serverConfigsAtom,
    connectionPhaseAtom: input.connectionPhaseAtom,
    snapshotAtom: input.snapshotAtom,
    threadShellAtom: input.threadShellAtom,
    pendingRequestsAtom: input.pendingRequestsAtom,
    threadStateAtom: input.threadStateAtom,
    leadAsksAtom: input.leadAsksAtom,
    snoozedRequestsAtom: input.snoozedRequestsAtom,
    snoozedLeadAsksAtom: input.snoozedLeadAsksAtom,
    enabledAtom,
    leadIdsAtom,
    askCard,
    isAnswered,
    requestState,
  });

  const rowOf = (read: <A>(atom: Atom.Atom<A>) => A, ref: ScopedThreadRef) =>
    read(input.snapshotAtom(ref.environmentId))?.threads.find(({ id }) => id === ref.threadId);

  /** How many questions of a thread, and on a lead of everything under it, the user put away. */
  const snoozedCountFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): number => {
      const own = rowOf(get, ref);
      const below = get(isLeadFamily(key)) ? get(input.snoozedLeadAsksAtom(ref)) : [];
      return below.reduce(
        (count, { thread }) => count + snoozedCount(thread),
        own === undefined ? 0 : snoozedCount(own),
      );
    });
  });

  /** Whether a question can be put away: its machine brings it back, and its row lists it. */
  const canSnoozeFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.family((requestId: string) =>
      Atom.make((get): boolean => {
        const config = get(input.serverConfigsAtom).get(ref.environmentId);
        const row = rowOf(get, ref);
        return (
          hasFeatureFlag(config, "questionSnooze") &&
          row !== undefined &&
          [row.pendingRuntimeRequest, snoozedRequestOf(row)].some(
            (request) => request?.open?.some(({ id }) => id === requestId) === true,
          )
        );
      }),
    );
  });

  /**
   * Whether a question can be snoozed while telling the thread to continue without the user.
   * Disabled once the thread was already told about this question, or for approvals/unsupported tools.
   */
  const canTellSnoozedFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.family((requestId: string) =>
      Atom.make((get): boolean => {
        const config = get(input.serverConfigsAtom).get(ref.environmentId);
        const row = rowOf(get, ref);
        if (!hasFeatureFlag(config, "questionSnoozeTell") || row === undefined) return false;
        if (snoozedTold(row, requestId)) return false;
        const open = [
          ...(row.pendingRuntimeRequest?.open ?? []),
          ...(snoozedRequestOf(row)?.open ?? []),
        ].find(({ id }) => id === requestId);
        return open !== undefined && canTellSnoozedRequest(open);
      }),
    );
  });

  /** Whether a question of the thread's own holds the composer, which leaves no room for others. */
  const composerAsksFamily = Atom.family((key: string) =>
    Atom.make(
      (get) => (get(input.ownRequestsAtom(parseThreadKey(key)))?.userInputs.length ?? 0) > 0,
    ),
  );

  /** What waits at a lead, as the list of all that waits has it: its own, and all below it. */
  const asksAt = (get: Atom.AtomContext, lead: ScopedThreadRef) => {
    const own = rowOf(get, lead);
    const kind = own === undefined ? null : leadAskKind(own);
    return [
      ...(own === undefined || kind === null
        ? []
        : [{ environmentId: lead.environmentId, thread: own, kind }]),
      ...get(input.leadAsksAtom(lead)),
    ];
  };

  const countsFamily = Atom.family((key: string) => {
    const lead = parseThreadKey(key);
    // Sidebar rows read this, so it stays off the lead's and the children's details, which are all
    // that names a child on a machine this app is not connected to.
    return Atom.make((get) => {
      const counts = noChildren();
      if (!get(isLeadFamily(key))) return counts;
      for (const { presentation } of listedThreads(get, lead).listed) {
        counts[presentation.state] += 1;
      }
      counts["needs-you"] = asksAt(get, lead)
        .filter(({ environmentId }) => needsYou.isReached(get, environmentId))
        .reduce((sum, ask) => sum + waitingCount(get, ask), 0);
      return counts;
    }).pipe(
      Atom.withEquality<Record<LeadChildState, number>>(
        (left, right) =>
          left["needs-you"] === right["needs-you"] &&
          left.ready === right.ready &&
          left.working === right.working &&
          left.open === right.open &&
          left.settled === right.settled,
      ),
    );
  });

  // The lead's own project first, then those of its open threads, in an order that says nothing
  // about the threads. Sidebar rows read this too.
  const projectRefsFamily = Atom.family((key: string) => {
    const lead = parseThreadKey(key);
    return Atom.make((get): ReadonlyArray<ScopedProjectRef> => {
      if (!get(isLeadFamily(key))) return NO_PROJECT_REFS;
      const own = get(input.snapshotAtom(lead.environmentId))?.threads.find(
        (thread) => thread.id === lead.threadId,
      );
      if (own === undefined) return NO_PROJECT_REFS;
      const others = new Map<string, ScopedProjectRef>();
      for (const { thread, shell, presentation } of listedThreads(get, lead).listed) {
        if (presentation.state === "settled") continue;
        const { environmentId } = thread;
        others.set(`${environmentId}:${shell.projectId}`, {
          environmentId,
          projectId: shell.projectId,
        });
      }
      return [
        { environmentId: lead.environmentId, projectId: own.projectId },
        ...[...others].sort(([left], [right]) => left.localeCompare(right)).map(([, ref]) => ref),
      ];
    }).pipe(
      Atom.withEquality<ReadonlyArray<ScopedProjectRef>>(
        (left, right) => projectRefCollectionKey(left) === projectRefCollectionKey(right),
      ),
    );
  });

  const news = new Map<string, string>();
  const placementsAtom = Atom.make((get): LeadPlacements => {
    const working = new Set<string>();
    const returning = new Set<string>();
    for (const environmentId of get(input.serverConfigsAtom).keys()) {
      const leads = get(leadIdsAtom(environmentId));
      if (leads.size === 0) continue;
      for (const shell of get(input.snapshotAtom(environmentId))?.threads ?? []) {
        if (!leads.has(shell.id)) continue;
        const ref = { environmentId, threadId: shell.id };
        const key = scopedThreadKey(ref);
        const counts = get(countsFamily(threadKey(ref)));
        // Also what the number still holds back, so that no lead changes its place meanwhile.
        const asks = asksAt(get, ref).length > 0;
        if (shell.settledOverride !== "settled") {
          if (!asks && counts.working > 0 && shell.pendingRuntimeRequest === null) working.add(key);
          continue;
        }
        // The server brings a lead back for its own machine's threads; only a client sees the rest.
        const { settledAt } = shell;
        if (!asks || settledAt === null) continue;
        const asksSince = get(input.leadAsksAtom(ref)).some(({ thread }) => {
          const request = thread.pendingRuntimeRequest;
          if (request === null) return false;
          // One that was put away counts as asked when it came back.
          const askedAt =
            // oxlint-disable-next-line effecttsgo/global-date -- compared with a time the user chose
            dueSince(thread, request.id, Date.now()) ?? DateTime.toEpochMillis(request.createdAt);
          return askedAt > DateTime.toEpochMillis(settledAt);
        });
        if (asksSince) returning.add(key);
      }
    }
    return { working, returning, news };
  }).pipe(
    Atom.withEquality<LeadPlacements>(
      (left, right) =>
        sameKeys(left.working, right.working) && sameKeys(left.returning, right.returning),
    ),
  );

  // "all" leaves the timeline alone; the others hide the lead's work, by whether a turn runs.
  const viewFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): "all" | "idle" | "working" => {
      // The work shows once it is here: until then its rows would be empty.
      if (!get(isLeadFamily(key)) || (get(workShownAtom(key)) && !get(holdsSmallViewAtom(key)))) {
        return "all";
      }
      const thread = get(input.snapshotAtom(ref.environmentId))?.threads.find(
        (candidate) => candidate.id === ref.threadId,
      );
      return thread !== undefined && thread.activeRunId !== null ? "working" : "idle";
    });
  });

  const quietFamily = Atom.family((key: string) =>
    Atom.make((get) => get(isLeadFamily(key)) && !get(workShownAtom(key))),
  );

  const hiddenQueuedFamily = Atom.family((key: string) =>
    Atom.make((get): number =>
      get(viewFamily(key)) === "all"
        ? 0
        : get(input.structureValueAtom(parseThreadKey(key), selectLeadQueue)).hidden,
    ),
  );

  const updatesFamily = Atom.family((key: string) =>
    Atom.make((get): LeadUpdates | null => {
      if (get(viewFamily(key)) === "all") return null;
      const queue = get(input.structureValueAtom(parseThreadKey(key), selectLeadQueue));
      // oxlint-disable-next-line effecttsgo/global-date -- compared with a wait shown to the viewer
      const now = Date.now();
      const { updates, checkAt } = leadUpdatesAt(queue, now);
      if (checkAt !== null) {
        // oxlint-disable-next-line effecttsgo/global-timers -- a synchronous Atom refresh must be cancellable before its next deadline
        const timer = setTimeout(() => get.refreshSelf(), checkAt - now);
        get.addFinalizer(() => clearTimeout(timer));
      }
      return updates;
    }),
  );

  const freshStartFamily = Atom.family((key: string) =>
    Atom.make((get): LeadFreshStart | null => {
      // oxlint-disable-next-line effecttsgo/global-date -- compared with a time shown to the viewer
      const now = Date.now();
      const runs = get(input.structureValueAtom(parseThreadKey(key), selectLeadFreshRuns));
      const { shown, checkAt } = leadFreshStartAt(runs, now);
      if (checkAt !== null) {
        // oxlint-disable-next-line effecttsgo/global-timers -- a synchronous Atom refresh must be cancellable before its next deadline
        const timer = setTimeout(() => get.refreshSelf(), checkAt - now);
        get.addFinalizer(() => clearTimeout(timer));
      }
      return shown;
    }),
  );

  const startsFreshLaterFamily = Atom.family((key: string) =>
    Atom.make(
      (get) => get(actionsFamily(key)).startsFresh === true && get(freshStartFamily(key)) === null,
    ),
  );

  const sinceFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): number | null => {
      const since = get(input.snapshotAtom(ref.environmentId))?.threads.find(
        (candidate) => candidate.id === ref.threadId,
      )?.leadSince;
      return since == null ? null : DateTime.toEpochMillis(since);
    });
  });

  const messagesQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:lead-thread:messages",
    tag: LEAD_THREAD_WS_METHODS.leadThreadMessages,
    staleTimeMs: Number.POSITIVE_INFINITY,
    persistence: leadMessagesPersistence,
  });

  const conversation = createLeadConversation({
    hidesWorkAtom: Atom.family((key: string) => Atom.make((get) => get(viewFamily(key)) !== "all")),
    rowsAtom: (key) => input.visibleTurnItemsAtom(parseThreadKey(key)),
    leadSinceAtom: sinceFamily,
    answerAtom: ({ environmentId, ...query }) => messagesQuery({ environmentId, input: query }),
    shownRows: (rows, leadSince) => leadTurnItems(rows, { isWorking: false, leadSince }),
  });

  const dispatch = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:lead-thread",
    tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  });

  const catchUp = createLeadCatchUp({
    isLeadAtom: isLeadFamily,
    snapshotAtom: input.snapshotAtom,
    dispatch: (registry, environmentId, command) =>
      runAtomCommand(
        registry,
        dispatch,
        { environmentId, input: command },
        { reportFailure: false },
      ),
  });

  /** Shown before the server answers, and taken back when it refuses. */
  const dispatchTag: Pick<typeof dispatch, "label" | "run"> = {
    label: dispatch.label,
    run: (registry, target) => {
      const { environmentId, input: command } = target;
      if (command.type !== "thread.tag.set") return dispatch.run(registry, target);
      return ThreadCommandQueue.use((queue) =>
        queue.optimistic(
          { environmentId, threadId: command.threadId },
          withTag(command.tag, command.tagged),
          dispatch.run(registry, target),
        ),
      ).pipe(provideAtomRuntime(registry, runtime));
    },
  };

  const setTag = (
    tag: string,
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    tagged: boolean,
    newId: () => string,
  ) =>
    runAtomCommand(
      registry,
      dispatchTag,
      {
        environmentId: ref.environmentId,
        input: leadTagCommand({
          commandId: CommandId.make(newId()),
          threadId: ref.threadId,
          tag,
          tagged,
        }),
      },
      { reportFailure: false },
    );

  type TagSetter = (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    tagged: boolean,
    newId: () => string,
  ) => ReturnType<typeof setTag>;
  const setLead: TagSetter = (...args) => setTag(LEAD_THREAD_TAG, ...args);
  /** Lets a lead continue with a fresh context once it is long, or stops that. */
  const setStartsFresh: TagSetter = async (...args) => {
    const [registry, ref] = args;
    const saves = savesStartsFreshFamily(threadKey(ref));
    registry.set(saves, true);
    const result = await setTag(FRESH_START_TAG, ...args);
    registry.set(saves, false);
    return result;
  };

  /** Puts a question away until a time. Preserves whether the thread was already told. */
  const snoozeQuestion = (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    requestId: string,
    until: string,
    newId: () => string,
  ) => {
    const row = rowOf((atom) => registry.get(atom), ref);
    const told = row !== undefined && snoozedTold(row, requestId);
    return setTag(
      snoozeTag(requestId, Date.parse(until), newId(), told),
      registry,
      ref,
      true,
      newId,
    );
  };

  const tellSnoozeCommand = createEnvironmentRpcCommand(runtime, {
    label: "leadThreads.snoozeQuestionAndTell",
    tag: LEAD_THREAD_WS_METHODS.questionSnoozeTell,
  });

  /** Snoozes a question and tells the thread to carry on without the user's answer. */
  const snoozeQuestionAndTell = (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    requestId: string,
    until: string,
    newId: () => string,
  ) =>
    runAtomCommand(
      registry,
      tellSnoozeCommand,
      {
        environmentId: ref.environmentId,
        input: {
          threadId: ref.threadId,
          requestId: RuntimeRequestId.make(requestId),
          until,
          choice: newId(),
        },
      },
      { reportFailure: false },
    );

  /** Brings a question back before its time. Null when it is back already. */
  const wakeQuestion = async (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    requestId: string,
    newId: () => string,
  ) => {
    const row = rowOf((atom) => registry.get(atom), ref);
    const results = await Promise.all(
      (row === undefined ? [] : snoozeTagsOf(row, requestId)).map((tag) =>
        setTag(tag, registry, ref, false, newId),
      ),
    );
    return results.find(({ _tag }) => _tag === "Failure") ?? results[0] ?? null;
  };

  /** Puts a thread under a lead, or with null takes it out of the one it is under. */
  const putUnderLead = (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    lead: LeadChoice | null,
    newId: () => string,
  ) => {
    const tag =
      lead === null ? registry.get(ledByFamily(threadKey(ref))) : ledByTag(lead.ref.threadId);
    if (tag === null) return null;
    return runAtomCommand(
      registry,
      dispatch,
      {
        environmentId: ref.environmentId,
        input: leadTagCommand({
          commandId: CommandId.make(newId()),
          threadId: ref.threadId,
          tag,
          tagged: lead !== null,
          ...(lead === null
            ? { liveLeads: liveLeads(registry.get(placesAtom), ref.threadId) }
            : { leadParent: { ...lead.ref, title: lead.title } }),
        }),
      },
      { reportFailure: false },
    );
  };

  /** Each app's hook: threads the user put under a lead keep it when one of them moves. */
  const startFollowing = (registry: AtomRegistry.AtomRegistry) =>
    startLeadFollow(registry, {
      movesAtom: followMovesAtom,
      mayChange: (environmentId) =>
        !sessionDeniesScope(
          registry.get(sessionStateAtom(environmentId)),
          AuthOrchestrationOperateScope,
        ),
      dispatch: async (environmentId, command) =>
        (
          await runAtomCommand(
            registry,
            dispatch,
            { environmentId, input: command },
            { reportFailure: false },
          )
        )._tag === "Success",
    });

  /** Starts the next waiting update, as an idle lead's queue does by itself. */
  const deliverUpdates = (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    newId: () => string,
  ) =>
    runAtomCommand(
      registry,
      dispatch,
      {
        environmentId: ref.environmentId,
        input: {
          type: "queue.resume",
          commandId: CommandId.make(newId()),
          threadId: ref.threadId,
        },
      },
      { reportFailure: false },
    );

  /** Tagged before its first message, so the first turn already gets the lead rules. */
  const createLead = async (
    registry: AtomRegistry.AtomRegistry,
    input: Omit<Parameters<typeof leadCreateCommand>[0], "commandId" | "threadId"> & {
      readonly environmentId: EnvironmentId;
    },
    newId: () => string,
  ) => {
    const { environmentId, ...create } = input;
    const ref: ScopedThreadRef = { environmentId, threadId: ThreadId.make(newId()) };
    const created = await runAtomCommand(
      registry,
      dispatch,
      {
        environmentId,
        input: leadCreateCommand({
          ...create,
          commandId: CommandId.make(newId()),
          threadId: ref.threadId,
        }),
      },
      { reportFailure: false },
    );
    const result = created._tag === "Failure" ? created : await setLead(registry, ref, true, newId);
    return { ref, result };
  };

  return {
    ...catchUp,
    ...needsYou,
    quickAdd,
    briefAtom,
    enabledAtom,
    leadIdsAtom,
    setLead,
    setStartsFresh,
    setCheckIn: checkIns.setCheckIn,
    createLead,
    putUnderLead,
    startFollowing,
    snoozeQuestion,
    snoozeQuestionAndTell,
    wakeQuestion,
    canSnoozeQuestionAtom: (ref: ScopedThreadRef, requestId: string) =>
      canSnoozeFamily(threadKey(ref))(requestId),
    canTellSnoozedQuestionAtom: (ref: ScopedThreadRef, requestId: string) =>
      canTellSnoozedFamily(threadKey(ref))(requestId),
    snoozedCountOfAtom: (ref: ScopedThreadRef) => snoozedCountFamily(threadKey(ref)),
    deliverUpdates,
    placementsAtom,
    placementAtom: (ref: ScopedThreadRef) => placementFamily(threadKey(ref)),
    actionsAtom: (ref: ScopedThreadRef) => actionsFamily(threadKey(ref)),
    workShownAtom: (ref: ScopedThreadRef) => workShownAtom(threadKey(ref)),
    /** A lead refreshes quietly, unless the user waits for its own work. */
    refreshesQuietlyAtom: (ref: ScopedThreadRef) => quietFamily(threadKey(ref)),
    sinceAtom: (ref: ScopedThreadRef) => sinceFamily(threadKey(ref)),
    earlierMessagesAtom: (ref: ScopedThreadRef) => conversation.earlierMessagesAtom(threadKey(ref)),
    /** Why updates the lead's view leaves out do not reach the lead. Null while nothing is wrong. */
    updatesAtom: (ref: ScopedThreadRef) => updatesFamily(threadKey(ref)),
    /** The handover note being written, the fresh start, or that it just happened. */
    freshStartAtom: (ref: ScopedThreadRef) => freshStartFamily(threadKey(ref)),
    /** It may start fresh, and nothing of that is happening yet. */
    startsFreshLaterAtom: (ref: ScopedThreadRef) => startsFreshLaterFamily(threadKey(ref)),
    /** How many queued messages a lead's view leaves out. */
    hiddenQueuedAtom: (ref: ScopedThreadRef) => hiddenQueuedFamily(threadKey(ref)),
    viewAtom: (ref: ScopedThreadRef) => viewFamily(threadKey(ref)),
    isLeadAtom: (ref: ScopedThreadRef) => isLeadFamily(threadKey(ref)),
    childrenAtom: (ref: ScopedThreadRef) => childrenFamily(threadKey(ref)),
    cardsAtom: (ref: ScopedThreadRef) => cardsFamily(threadKey(ref)),
    composerAsksAtom: (ref: ScopedThreadRef) => composerAsksFamily(threadKey(ref)),
    countsAtom: (ref: ScopedThreadRef) => countsFamily(threadKey(ref)),
    projectRefsAtom: (ref: ScopedThreadRef) => projectRefsFamily(threadKey(ref)),
  };
}

interface LeadTimelineEntry {
  readonly kind: string;
  readonly createdAt: string;
  readonly message?: {
    readonly role: string;
    readonly createdBy?: string | undefined;
    readonly scheduledTaskId?: string | undefined;
    readonly runId?: string | null;
    readonly text?: string;
  };
  readonly runId?: string | null;
  readonly entry?: { readonly itemType?: string | undefined; readonly runId?: string | null };
  readonly projectedItem?: { readonly item: { readonly type: string } } | undefined;
}

// Rows the agent addresses to the user, beside its sent messages.
const ADDRESSED_KINDS: ReadonlySet<string> = new Set([
  "html-render",
  "home-widget",
  "mcp-app",
  "proposed-plan",
]);

export type { LeadView };

/** The web timeline, which filters its derived entries. */
export const leadTimelineEntries = <Entry extends LeadTimelineEntry>(
  entries: ReadonlyArray<Entry>,
  view: LeadView,
): ReadonlyArray<Entry> =>
  filterLeadRows(
    entries,
    view,
    (entry) => {
      if (entry.kind === "message" && entry.message !== undefined) {
        return entry.message.role === "assistant"
          ? leadReplyKind(entry.message.text)
          : leadFromUserKind(entry.message);
      }
      if (entry.kind === "sent-message") return "sent";
      if (ADDRESSED_KINDS.has(entry.kind)) return "addressed";
      return leadItemTypeKind(entry.projectedItem?.item.type ?? entry.entry?.itemType);
    },
    (entry) => entry.message?.runId ?? entry.runId ?? entry.entry?.runId,
    (entry) => Date.parse(entry.createdAt),
  );

/** The mobile feeds, which are built from turn items. */
export const leadTurnItems = (
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  view: LeadView,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> => filterLeadTurnItems(rows, view);
