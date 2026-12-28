/**
 * Fork: background worker that releases queued runs held only by a server restart, on startup and
 * once any restart continuation finishes cleanly.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  alreadyIntentionallyHeld,
  isRestartHeld,
  LIVE_OR_QUEUED,
  LIVE_RUN_STATUSES,
} from "./RestartQueueReleaseFork.ts";

const CONTINUATION_WAIT_LIMIT = Duration.minutes(2);

interface ThreadIdRow {
  readonly thread_id: string;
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
        INDEXED BY orchestration_v2_projection_runs_recovery_idx
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND status = 'queued'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.queueHeld') IS 1
          AND json_extract(payload_json, '$.queueHeldByRestart') IS 1
      `.pipe(NodeSqliteClient.readOnly);
      return rows.map((row) => row.thread_id as ThreadId);
    },
  );

  const step = Effect.fn("RestartQueueRelease.step")(function* (threadId: ThreadId) {
    const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: LIVE_OR_QUEUED,
      includeLatestExecutedRun: true,
    });
    if (thread.archivedAt !== null || thread.deletedAt !== null) return;
    if (!runs.some((run) => run.status === "queued" && isRestartHeld(run))) return;
    if (runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) return;
    if (runs.some((run) => run.status === "queued" && alreadyIntentionallyHeld(run))) return;

    const settled = yield* outbox.awaitRestartContinuations(threadId).pipe(
      Effect.timeoutOption(CONTINUATION_WAIT_LIMIT),
      Effect.catchCause(() => Effect.succeedNone),
    );
    if (Option.isNone(settled)) {
      yield* Effect.logWarning("timed out waiting for restart continuations to settle", {
        threadId,
      });
    }
    yield* Effect.uninterruptible(engine.releaseRestartHeldRuns(threadId));
  });

  const matters = (event: OrchestrationV2DomainEvent): boolean =>
    (event.type === "run.updated" &&
      (event.payload.status === "completed" ||
        event.payload.status === "interrupted" ||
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
    // Subscribe to lifecycle events before scanning startup rows so no completion is missed.
    yield* forkParked(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* engine
            .streamReactorEvents("lifecycle")
            .pipe(Stream.toQueue({ capacity: "unbounded" }));
          const threadIds = yield* findRestartHeldThreadIds().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("looking for restart-held queues failed", { cause }).pipe(
                Effect.as([] as ReadonlyArray<ThreadId>),
              ),
            ),
          );
          yield* Effect.forEach(threadIds, look, { discard: true });
          for (;;) {
            const event = yield* Queue.take(events);
            if (matters(event)) yield* look(event.threadId);
          }
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("restart queue release loop failed", { cause }),
        ),
      ),
    );
  });

  return { start, step, findRestartHeldThreadIds };
});

export const layer = Layer.effectDiscard(Effect.flatMap(make, (service) => service.start())).pipe(
  Layer.provide(Layer.mergeAll(ProjectionStore.layer, EffectOutbox.layer)),
);
