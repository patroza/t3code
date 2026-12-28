import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RestartQueueReleaseWorkerFork from "./RestartQueueReleaseWorkerFork.ts";

const runPayload = (input: {
  readonly id: RunId;
  readonly threadId: ThreadId;
  readonly ordinal: number;
  readonly status: "queued" | "completed";
  readonly queueHeld?: boolean;
  readonly queueHeldByRestart?: true;
}) =>
  JSON.stringify({
    id: input.id,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: `msg:${input.id}`,
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    ...(input.status === "queued" ? { queuePosition: 1 } : { queuePosition: null }),
    ...(input.queueHeld === undefined ? {} : { queueHeld: input.queueHeld }),
    ...(input.queueHeldByRestart === undefined
      ? {}
      : { queueHeldByRestart: input.queueHeldByRestart }),
    requestedAt: "2026-12-28T17:00:00.000Z",
    startedAt: input.status === "completed" ? "2026-12-28T17:00:01.000Z" : null,
    completedAt: input.status === "completed" ? "2026-12-28T17:00:02.000Z" : null,
    checkpointId: null,
    contextHandoffId: null,
  });

const threadPayload = (threadId: ThreadId) =>
  JSON.stringify({
    id: threadId,
    projectId: "proj-1",
    title: "Test",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
      depth: 0,
    },
    forkedFrom: null,
    createdAt: "2026-12-28T17:00:00.000Z",
    updatedAt: "2026-12-28T17:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
  });

const seedThread = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  run: Parameters<typeof runPayload>[0],
) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, 'proj-1', 'Test', 'codex', 'full-access', 'default',
        '2026-12-28T17:00:00.000Z', '2026-12-28T17:00:00.000Z', ${threadPayload(threadId)}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
      ) VALUES (
        ${run.id}, ${threadId}, ${run.ordinal}, 'codex', ${run.status},
        '2026-12-28T17:00:00.000Z', ${runPayload(run)}, 'codex'
      )
    `;
  });

describe("RestartQueueReleaseFork worker", () => {
  it.effect(
    "finds only restart-held threads via indexed SQL and waits for pending continuation outbox effect",
    () => {
      const released: Array<ThreadId> = [];
      const releasedGate = Deferred.makeUnsafe<void>();
      const fakeOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
        releaseRestartHeldRuns: (threadId: ThreadId) =>
          Effect.sync(() => {
            released.push(threadId);
          }).pipe(Effect.andThen(Deferred.succeed(releasedGate, undefined)), Effect.asVoid),
      } as unknown as Orchestrator.OrchestratorV2["Service"]);

      const sqlite = SqlitePersistence.layerMemory;
      const testLayer = Layer.mergeAll(
        sqlite,
        ProjectionStore.layer.pipe(Layer.provide(sqlite)),
        EffectOutbox.layer.pipe(Layer.provide(sqlite)),
        fakeOrchestrator,
      ).pipe(Layer.provide(NodeCrypto.layer));

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* RestartQueueReleaseWorkerFork.make;

        const tRestart = ThreadId.make("t-restart-held");
        const tLegacy = ThreadId.make("t-legacy-held");
        const tWaiting = ThreadId.make("t-restart-with-continue");

        yield* seedThread(sql, tRestart, {
          id: RunId.make("r-restart"),
          threadId: tRestart,
          ordinal: 2,
          status: "queued",
          queueHeld: true,
          queueHeldByRestart: true,
        });
        yield* seedThread(sql, tLegacy, {
          id: RunId.make("r-legacy"),
          threadId: tLegacy,
          ordinal: 2,
          status: "queued",
          queueHeld: true,
        });
        yield* seedThread(sql, tWaiting, {
          id: RunId.make("r-waiting"),
          threadId: tWaiting,
          ordinal: 2,
          status: "queued",
          queueHeld: true,
          queueHeldByRestart: true,
        });

        // Enqueue a pending provider-runtime.continue effect for tWaiting.
        yield* outbox.enqueue([
          {
            id: "effect:restart-continuation:r-prev",
            commandId: CommandId.make("cmd:reconcile"),
            threadId: tWaiting,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: RunId.make("r-prev"),
              processLossCount: 1,
            },
          },
        ]);

        // Only threads with queueHeld=true AND queueHeldByRestart=true are returned.
        const found = yield* worker.findRestartHeldThreadIds();
        assert.deepEqual(found.toSorted(), [tRestart, tWaiting].toSorted());

        // tRestart releases immediately.
        yield* worker.step(tRestart);
        assert.deepEqual(released, [tRestart]);

        // tLegacy (no queueHeldByRestart tag) is skipped.
        yield* worker.step(tLegacy);
        assert.deepEqual(released, [tRestart]);

        // tWaiting blocks until its pending provider-runtime.continue effect settles.
        const waitingFiber = yield* Effect.forkChild(worker.step(tWaiting));
        yield* Effect.yieldNow;
        assert.deepEqual(released, [tRestart]);

        // Settle the continuation effect (simulating skipped continuation) -> tWaiting releases.
        const claimed = yield* outbox.claimNext({ workerId: "test-worker", lane: "turns" });
        assert.isTrue(claimed._tag === "Some");
        if (claimed._tag === "Some") {
          yield* outbox.succeed({ effectId: claimed.value.id, workerId: "test-worker" });
        }
        yield* Fiber.join(waitingFiber);
        assert.deepEqual(released, [tRestart, tWaiting]);
      }).pipe(Effect.provide(Layer.fresh(testLayer)));
    },
  );
});
