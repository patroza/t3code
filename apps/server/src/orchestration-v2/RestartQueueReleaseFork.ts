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
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

export const LIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
export const LIVE_OR_QUEUED = ["queued", "preparing", "starting", "running", "waiting"] as const;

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
 * Tags runs newly placed on hold by runtime recovery so the fork worker can release them after the
 * restart. Never overrides an existing intentional hold or a run with an active Stop request.
 */
export function markRestartHold(
  run: Pick<OrchestrationV2Run, "id" | "ordinal" | "queueHeld" | "queueHeldByRestart">,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>,
  turnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "type" | "runId" | "status">>,
): { readonly queueHeldByRestart?: true } {
  if (run.queueHeld === true) {
    return run.queueHeldByRestart === true ? { queueHeldByRestart: true } : {};
  }
  if (hasActiveInterrupt(run.id, turnItems)) return {};
  const stoppedAhead = runs.some(
    (candidate) =>
      candidate.ordinal < run.ordinal &&
      LIVE_RUN_STATUSES.has(candidate.status) &&
      hasActiveInterrupt(candidate.id, turnItems),
  );
  return stoppedAhead ? {} : { queueHeldByRestart: true };
}

/**
 * When a message queues behind an already-held queue during shutdown or before release, inherit
 * the restart-hold tag only if every currently held run is held solely by a restart.
 */
export function inheritedRestartHold(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "status" | "queueHeld" | "queueHeldByRestart">>,
): { readonly queueHeldByRestart?: true } {
  const held = runs.filter((run) => run.status === "queued" && run.queueHeld === true);
  return held.length > 0 && held.every(isRestartHeld) ? { queueHeldByRestart: true } : {};
}

const isUserMessage = (
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "scheduledTaskId"> | undefined,
): boolean =>
  message !== undefined && message.createdBy === "user" && message.scheduledTaskId === undefined;

/**
 * Whether a held user message from a restart is still waiting, so reports/unattended runs must not
 * jump ahead of it.
 */
export const hasRestartHeldUserRun = (
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "status" | "queueHeld" | "queueHeldByRestart" | "userMessageId">
  >,
  messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "scheduledTaskId">
  >,
): boolean =>
  runs.some(
    (run) =>
      run.status === "queued" &&
      isRestartHeld(run) &&
      isUserMessage(messages.find((message) => message.id === run.userMessageId)),
  );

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

const latestExecuted = (
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | undefined => {
  let latest: OrchestrationV2Run | undefined;
  for (const run of runs) {
    if (run.status === "queued") continue;
    if (run.status === "cancelled" && run.startedAt === null) continue;
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
};

/**
 * Decides which restart-held queued runs may be released right now under the thread lock.
 * Returns empty when the thread is busy, has an intentional hold, stopped/failed, or awaits worktree setup.
 */
export function restartHoldReleaseEvents(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "providerTurns"
  >,
  worktreePending: boolean,
  now: DateTime.Utc,
): ReadonlyArray<EventWithoutId> {
  const { thread, runs, turnItems, providerTurns } = projection;
  if (thread.archivedAt !== null || thread.deletedAt !== null || worktreePending) return [];
  if (runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) return [];
  const queued = runs.filter((run) => run.status === "queued");
  if (queued.some(alreadyIntentionallyHeld)) return [];
  const restartHeld = queued.filter(isRestartHeld);
  if (restartHeld.length === 0) return [];
  const latest = latestExecuted(runs);
  if (
    latest !== undefined &&
    (latest.status === "failed" ||
      latest.status === "interrupted" ||
      hasActiveInterrupt(latest.id, turnItems))
  ) {
    return [];
  }
  const acceptedAttempts = new Set(
    providerTurns.flatMap((turn) => (turn.runAttemptId === null ? [] : [turn.runAttemptId])),
  );
  const releasable = restartHeld
    .filter(
      (run) =>
        !hasActiveInterrupt(run.id, turnItems) &&
        (run.activeAttemptId === null || !acceptedAttempts.has(run.activeAttemptId)),
    )
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));
  return releasable.map((run) => ({
    type: "run.updated" as const,
    threadId: thread.id,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: { ...clearRestartHold(run), queueHeld: false },
  }));
}

/** Loads only the runs, stop markers, and attempt turns needed to decide a restart-hold release. */
export const loadRestartHoldReleaseEvents = Effect.fn("RestartQueueRelease.loadReleaseEvents")(
  function* (
    projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
    threadId: ThreadId,
    isWorktreePending: (
      projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
    ) => boolean,
    now: DateTime.Utc,
  ) {
    const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: LIVE_OR_QUEUED,
      latestRunLimit: 5,
    });
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      isWorktreePending({ thread, runs })
    ) {
      return [];
    }
    if (runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) return [];
    const queued = runs.filter((run) => run.status === "queued");
    if (queued.some(alreadyIntentionallyHeld)) return [];
    const restartHeld = queued.filter(isRestartHeld);
    if (restartHeld.length === 0) return [];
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
    return restartHoldReleaseEvents({ thread, runs, turnItems, providerTurns }, false, now);
  },
);
