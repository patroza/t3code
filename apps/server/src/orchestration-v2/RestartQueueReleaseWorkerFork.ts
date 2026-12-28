/**
 * Fork: background worker that releases queued runs held only by a server restart, on startup and
 * once any restart continuation finishes cleanly.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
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
  Layer.provide(Layer.mergeAll(ProjectionStore.layer, EffectOutbox.layer)),
);
