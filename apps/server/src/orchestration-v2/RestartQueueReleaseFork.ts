/**
 * Fork: pure rules for restart-only queue holds. Kept free of runtime imports from Orchestrator
 * or ProjectionStore so upstream modules can call these hooks without circular dependencies.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";
import { isSnoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

export const LIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
export const LIVE_OR_QUEUED = ["queued", "preparing", "starting", "running", "waiting"] as const;
const LIVE_QUEUED_OR_FAILED = [
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
  "failed",
  "interrupted",
] as const;

/** Caps automatic resends of an unaccepted send that keeps crashing the server during startup. */
const MAX_RESTART_RESENDS = 3;

type EventWithoutId = Omit<OrchestrationV2DomainEvent, "id">;

/** Whether a queued run was held solely by server shutdown/startup recovery. */
export const isRestartHeld = (
  run: Pick<OrchestrationV2Run, "queueHeld" | "queueHeldByRestart">,
): boolean => run.queueHeld === true && run.queueHeldByRestart === true;

/** Whether a queued run is already held for a non-restart reason (Stop, failure, rewind, etc.). */
export const alreadyIntentionallyHeld = (
  run: Pick<OrchestrationV2Run, "queueHeld" | "queueHeldByRestart">,
): boolean => run.queueHeld === true && run.queueHeldByRestart !== true;

/** Removes the restart-hold tag whenever a hold is cleared or superseded by an intentional hold. */
export function clearRestartHold(run: OrchestrationV2Run): OrchestrationV2Run {
  if (run.queueHeldByRestart === undefined) return run;
  const { queueHeldByRestart: _, ...rest } = run;
  return rest;
}

const hasActiveInterrupt = (
  runId: OrchestrationV2Run["id"],
  turnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "type" | "runId" | "status">>,
): boolean =>
  turnItems.some(
    (item) =>
      item.type === "run_interrupt_request" && item.runId === runId && item.status !== "cancelled",
  );

/**
 * Builds the `run.updated` payload when runtime recovery holds a run. Always strips any stale
 * `queueHeldByRestart` first, never overrides an intentional hold or active Stop, and caps
 * automatic resends of unaccepted runs at `MAX_RESTART_RESENDS`.
 */
export function withRestartHold(
  run: OrchestrationV2Run,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>,
  turnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "type" | "runId" | "status">>,
): OrchestrationV2Run {
  const clean = clearRestartHold(run);
  const stoppedAhead =
    hasActiveInterrupt(run.id, turnItems) ||
    runs.some(
      (candidate) =>
        candidate.ordinal < run.ordinal &&
        LIVE_RUN_STATUSES.has(candidate.status) &&
        hasActiveInterrupt(candidate.id, turnItems),
    );
  if (run.queueHeld === true) {
    return run.queueHeldByRestart === true && !stoppedAhead
      ? { ...clean, status: "queued", queueHeld: true, queueHeldByRestart: true }
      : { ...clean, status: "queued", queueHeld: true };
  }
  if (stoppedAhead) {
    return { ...clean, status: "queued", queueHeld: true };
  }
  if (run.status !== "queued") {
    const nextCount = (run.restartResendCount ?? 0) + 1;
    return nextCount > MAX_RESTART_RESENDS
      ? { ...clean, status: "queued", queueHeld: true, restartResendCount: nextCount }
      : {
          ...clean,
          status: "queued",
          queueHeld: true,
          queueHeldByRestart: true,
          restartResendCount: nextCount,
        };
  }
  return { ...clean, status: "queued", queueHeld: true, queueHeldByRestart: true };
}

/** Centralizes hold flags for a newly queued run in `Orchestrator.message.dispatch`. */
export function queuedHoldFlags(input: {
  readonly worktreeMissing: boolean;
  readonly stoppedFollowUp: boolean;
  readonly cancelledSteerFollowUp: boolean;
  readonly inheritsHold: boolean;
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "status" | "queueHeld" | "queueHeldByRestart">
  >;
}): { readonly queueHeld?: true; readonly queueHeldByRestart?: true } {
  if (input.worktreeMissing || input.stoppedFollowUp) {
    return { queueHeld: true };
  }
  if (input.cancelledSteerFollowUp) {
    return { queueHeld: true, queueHeldByRestart: true };
  }
  if (input.inheritsHold) {
    const held = input.runs.filter((run) => run.status === "queued" && run.queueHeld === true);
    return held.length > 0 && held.every(isRestartHeld)
      ? { queueHeld: true, queueHeldByRestart: true }
      : { queueHeld: true };
  }
  return {};
}

const isUserMessage = (
  message:
    | Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "scheduledTaskId">
    | undefined,
): boolean =>
  message !== undefined &&
  // Not the user's words, but no report may go before it either.
  (isSnoozeTellMessageId(message.id) ||
    (message.createdBy === "user" && message.scheduledTaskId === undefined));

const latestExecuted = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "startedAt">>,
) => {
  let latest: Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "startedAt"> | undefined;
  for (const run of runs) {
    if (run.status === "queued") continue;
    if (run.status === "cancelled" && run.startedAt === null) continue;
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
};

const latestBlocksAutoRelease = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "startedAt">>,
  turnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "type" | "runId" | "status">>,
): boolean => {
  const latest = latestExecuted(runs);
  return (
    latest !== undefined &&
    (latest.status === "failed" ||
      latest.status === "interrupted" ||
      hasActiveInterrupt(latest.id, turnItems))
  );
};

/**
 * Whether a restart-held user message is about to be released and should delay lead reports.
 * Returns false after a failure or Stop so reports and retries never deadlock.
 */
export const restartHoldDelaysReports = (
  runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      | "id"
      | "ordinal"
      | "status"
      | "startedAt"
      | "queueHeld"
      | "queueHeldByRestart"
      | "userMessageId"
    >
  >,
  messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "scheduledTaskId">
  >,
  turnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "type" | "runId" | "status">>,
): boolean => {
  const queued = runs.filter((run) => run.status === "queued");
  if (queued.some(alreadyIntentionallyHeld)) return false;
  if (latestBlocksAutoRelease(runs, turnItems)) return false;
  return queued.some(
    (run) =>
      isRestartHeld(run) &&
      isUserMessage(messages.find((message) => message.id === run.userMessageId)),
  );
};

/**
 * Whether any restart-held queued message (user or agent) should prevent later reports from
 * steering into a running continuation turn ahead of it.
 */
export const restartHoldBlocksSteer = (
  runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      "id" | "ordinal" | "status" | "startedAt" | "queueHeld" | "queueHeldByRestart"
    >
  >,
  turnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "type" | "runId" | "status">>,
): boolean => {
  const queued = runs.filter((run) => run.status === "queued");
  if (queued.some(alreadyIntentionallyHeld)) return false;
  if (latestBlocksAutoRelease(runs, turnItems)) return false;
  return queued.some(isRestartHeld);
};

/** Blocks `releaseCompletedRunHolds` from releasing reports ahead of a restart-held user message. */
export const blocksUnattendedHoldRelease = (
  held: ReadonlyArray<
    Pick<OrchestrationV2Run, "queueHeld" | "queueHeldByRestart" | "userMessageId">
  >,
  messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "scheduledTaskId">
  >,
): boolean =>
  held.some(
    (run) =>
      isRestartHeld(run) &&
      isUserMessage(messages.find((message) => message.id === run.userMessageId)),
  );

export interface RestartHoldDecision {
  readonly events: ReadonlyArray<EventWithoutId>;
  readonly shouldStartQueue: boolean;
}

const demoteEvents = (
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  now: DateTime.Utc,
): ReadonlyArray<EventWithoutId> =>
  runs.map((run) => ({
    type: "run.updated" as const,
    threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: { ...clearRestartHold(run), queueHeld: true },
  }));

/**
 * Decides whether restart-held runs should be released, demoted to ordinary holds (Stop, missing
 * worktree, accepted attempt, or active interrupt), or kept waiting (busy or failed continuation).
 */
function restartHoldReleaseDecision(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "providerTurns"
  >,
  worktreePending: boolean,
  now: DateTime.Utc,
): RestartHoldDecision {
  const { thread, runs, turnItems, providerTurns } = projection;
  if (thread.archivedAt !== null || thread.deletedAt !== null) {
    return { events: [], shouldStartQueue: false };
  }
  if (runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) {
    return { events: [], shouldStartQueue: false };
  }
  const queued = runs.filter((run) => run.status === "queued");
  const restartHeld = queued.filter(isRestartHeld);
  if (restartHeld.length === 0) {
    return { events: [], shouldStartQueue: false };
  }
  if (worktreePending) {
    return { events: demoteEvents(thread.id, restartHeld, now), shouldStartQueue: false };
  }
  const latest = latestExecuted(runs);
  if (
    latest !== undefined &&
    (latest.status === "interrupted" || hasActiveInterrupt(latest.id, turnItems))
  ) {
    return { events: demoteEvents(thread.id, restartHeld, now), shouldStartQueue: false };
  }
  // Failed (not stopped): keep queueHeldByRestart so a later completed turn still releases it,
  // but never push it into a failed thread.
  if (latest !== undefined && latest.status === "failed") {
    return { events: [], shouldStartQueue: false };
  }
  if (queued.some(alreadyIntentionallyHeld)) {
    return { events: [], shouldStartQueue: false };
  }
  const acceptedAttempts = new Set(
    providerTurns.flatMap((turn) => (turn.runAttemptId === null ? [] : [turn.runAttemptId])),
  );
  const demoted: Array<OrchestrationV2Run> = [];
  const releasable: Array<OrchestrationV2Run> = [];
  for (const run of restartHeld.toSorted(
    (a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal),
  )) {
    if (
      hasActiveInterrupt(run.id, turnItems) ||
      (run.activeAttemptId !== null && acceptedAttempts.has(run.activeAttemptId))
    ) {
      demoted.push(run);
    } else {
      releasable.push(run);
    }
  }
  return {
    events: [
      ...demoteEvents(thread.id, demoted, now),
      ...releasable.map((run) => ({
        type: "run.updated" as const,
        threadId: thread.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...clearRestartHold(run), queueHeld: false },
      })),
    ],
    shouldStartQueue: releasable.length > 0,
  };
}

/** Loads the latest executed run, live/queued runs, stop markers, and attempt turns to decide release. */
export const loadRestartHoldReleaseDecision = Effect.fn("RestartQueueRelease.loadReleaseDecision")(
  function* (
    projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
    threadId: ThreadId,
    isWorktreePending: (
      projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
    ) => boolean,
    now: DateTime.Utc,
  ) {
    const initial = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: LIVE_OR_QUEUED,
      includeLatestExecutedRun: true,
    });
    if (initial.thread.archivedAt !== null || initial.thread.deletedAt !== null) {
      return { events: [], shouldStartQueue: false };
    }
    const { thread, runs } =
      initial.thread.worktreePath === null
        ? yield* projections.getThreadRecords(threadId, ["runs"], {
            runStatuses: LIVE_QUEUED_OR_FAILED,
            includeLatestExecutedRun: true,
          })
        : initial;
    if (runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) {
      return { events: [], shouldStartQueue: false };
    }
    const restartHeld = runs.filter((run) => run.status === "queued" && isRestartHeld(run));
    if (restartHeld.length === 0) {
      return { events: [], shouldStartQueue: false };
    }
    const latest = latestExecuted(runs);
    const interruptRunIds = [
      ...(latest === undefined ? [] : [latest.id]),
      ...restartHeld.map((run) => run.id),
    ];
    const attemptIds = restartHeld.flatMap((run) =>
      run.activeAttemptId === null ? [] : [run.activeAttemptId],
    );
    const { turnItems, providerTurns } = yield* projections.getThreadRecords(
      threadId,
      ["turnItems", "providerTurns"],
      {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: interruptRunIds,
        ...(attemptIds.length === 0 ? {} : { providerTurnAttemptIds: attemptIds }),
      },
    );
    return restartHoldReleaseDecision(
      { thread, runs, turnItems, providerTurns },
      isWorktreePending({ thread, runs }),
      now,
    );
  },
);
