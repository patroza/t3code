/**
 * Fork: releases queued runs that were held only because of a server restart, on normal threads
 * and leads alike, once the thread is idle (or its restart continuation completes cleanly).
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const LIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const LIVE_OR_QUEUED = ["queued", "preparing", "starting", "running", "waiting"] as const;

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
    projections: Pick<ProjectionStore.ProjectionStoreV2Shape, "getThreadRecords">,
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

interface ThreadIdRow {
  readonly thread_id: string;
}

interface EffectIdRow {
  readonly effect_id: string;
}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sql = yield* SqlClient.SqlClient;

  const findRestartHeldThreadIds = Effect.fn("RestartQueueRelease.findRestartHeldThreadIds")(
    function* () {
      const rows = yield* sql<ThreadIdRow>`
        SELECT DISTINCT thread_id
        FROM orchestration_v2_projection_runs
        WHERE status = 'queued'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.queueHeld') IS 1
          AND json_extract(payload_json, '$.queueHeldByRestart') IS 1
      `;
      return rows.map((row) => row.thread_id as ThreadId);
    },
  );

  const pendingContinuationEffectId = Effect.fn("RestartQueueRelease.pendingContinuation")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<EffectIdRow>`
        SELECT effect_id
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND status IN ('pending', 'running')
          AND effect_type = 'provider-runtime.continue'
        LIMIT 1
      `;
      return rows[0]?.effect_id;
    },
  );

  const step = Effect.fn("RestartQueueRelease.step")(function* (threadId: ThreadId) {
    // At most two iterations: wait for a pending continuation effect to settle, then re-check.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: LIVE_OR_QUEUED,
        latestRunLimit: 2,
      });
      if (thread.archivedAt !== null || thread.deletedAt !== null) return;
      if (!runs.some((run) => run.status === "queued" && isRestartHeld(run))) return;
      if (runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) return;
      if (runs.some((run) => run.status === "queued" && alreadyIntentionallyHeld(run))) return;
      const pendingContinue = yield* pendingContinuationEffectId(threadId);
      if (pendingContinue !== undefined) {
        if (attempt > 0) return;
        yield* outbox.awaitSettled(pendingContinue).pipe(Effect.ignore);
        continue;
      }
      yield* engine.releaseRestartHeldRuns(threadId);
      return;
    }
  });

  const matters = (event: OrchestrationV2DomainEvent): boolean =>
    (event.type === "run.updated" &&
      (event.payload.status === "completed" ||
        (event.payload.status === "queued" && isRestartHeld(event.payload)))) ||
    (event.type === "run.created" &&
      event.payload.status === "queued" &&
      isRestartHeld(event.payload));

  const start = Effect.fn("RestartQueueRelease.start")(function* () {
    const runners = yield* FiberMap.make<ThreadId>();
    const look = (threadId: ThreadId) =>
      FiberMap.run(
        runners,
        threadId,
        step(threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("releasing restart-held queue failed", { threadId, cause }),
          ),
        ),
      );
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        matters(event) ? look(event.threadId) : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("restart queue release stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(
      findRestartHeldThreadIds().pipe(
        Effect.flatMap((threadIds) => Effect.forEach(threadIds, look, { discard: true })),
        Effect.catchCause((cause) =>
          Effect.logWarning("looking for restart-held queues failed", { cause }),
        ),
      ),
    );
  });

  return { start, step, findRestartHeldThreadIds };
});

export const layer = Layer.effectDiscard(Effect.flatMap(make, (service) => service.start())).pipe(
  Layer.provide(ProjectionStore.layer),
);
