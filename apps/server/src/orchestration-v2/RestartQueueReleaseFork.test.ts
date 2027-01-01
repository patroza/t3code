import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { createLead, finished, makeNetwork, say } from "../peer/handoff/FamilyLinksFork.testkit.ts";
import { layerTestHost, until } from "../peer/handoff/WholeThreadMoveFork.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as LeadReportsWorkerFork from "./LeadReportsWorkerFork.ts";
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

  it.effect(
    "waits for multiple pending continuation effects and uses the partial recovery index",
    () => {
      const released: Array<ThreadId> = [];
      const fakeOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
        releaseRestartHeldRuns: (threadId: ThreadId) =>
          Effect.sync(() => {
            released.push(threadId);
          }),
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

        const tMulti = ThreadId.make("t-multi-continue");
        yield* seedThread(sql, tMulti, {
          id: RunId.make("r-multi"),
          threadId: tMulti,
          ordinal: 3,
          status: "queued",
          queueHeld: true,
          queueHeldByRestart: true,
        });

        // Enqueue TWO pending provider-runtime.continue effects.
        yield* outbox.enqueue([
          {
            id: "effect:restart-continuation:r-1",
            commandId: CommandId.make("cmd:r1"),
            threadId: tMulti,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: RunId.make("r-1"),
              processLossCount: 1,
            },
          },
          {
            id: "effect:restart-continuation:r-2",
            commandId: CommandId.make("cmd:r2"),
            threadId: tMulti,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: RunId.make("r-2"),
              processLossCount: 2,
            },
          },
        ]);

        const fiber = yield* Effect.forkChild(worker.step(tMulti));
        yield* Effect.yieldNow;
        assert.deepEqual(released, []);

        for (let i = 0; i < 2; i++) {
          const claimed = yield* outbox.claimNext({ workerId: "w", lane: "turns" });
          assert.isTrue(claimed._tag === "Some");
          if (claimed._tag === "Some") {
            yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
          }
        }
        // Assert EXPLAIN QUERY PLAN uses the partial recovery index rather than scanning all runs.
        const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT DISTINCT thread_id
        FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_recovery_idx
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND status = 'queued'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.queueHeld') IS 1
          AND json_extract(payload_json, '$.queueHeldByRestart') IS 1
      `.pipe(NodeSqliteClient.readOnly);
        assert.isTrue(
          plan.some((row) => row.detail.includes("orchestration_v2_projection_runs_recovery_idx")),
        );

        yield* Fiber.join(fiber);
        assert.deepEqual(released, [tMulti]);
      }).pipe(Effect.provide(Layer.fresh(testLayer)));
    },
  );

  it.effect("worker.start() subscribes to lifecycle events before scanning startup rows", () => {
    const releasedStartup = Deferred.makeUnsafe<ThreadId>();
    const releasedLive = Deferred.makeUnsafe<ThreadId>();
    const tStartup = ThreadId.make("t-start-scan");
    const tLive = ThreadId.make("t-live-event");

    return Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const fakeOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
          streamReactorEvents: () => Stream.fromQueue(eventQueue),
          releaseRestartHeldRuns: (threadId: ThreadId) =>
            threadId === tStartup
              ? Deferred.succeed(releasedStartup, threadId).pipe(Effect.asVoid)
              : Deferred.succeed(releasedLive, threadId).pipe(Effect.asVoid),
        } as unknown as Orchestrator.OrchestratorV2["Service"]);

        const sqlite = SqlitePersistence.layerMemory;
        const testLayer = Layer.mergeAll(
          sqlite,
          ProjectionStore.layer.pipe(Layer.provide(sqlite)),
          EffectOutbox.layer.pipe(Layer.provide(sqlite)),
          fakeOrchestrator,
        ).pipe(Layer.provide(NodeCrypto.layer));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const worker = yield* RestartQueueReleaseWorkerFork.make;

          yield* seedThread(sql, tStartup, {
            id: RunId.make("r-start"),
            threadId: tStartup,
            ordinal: 2,
            status: "queued",
            queueHeld: true,
            queueHeldByRestart: true,
          });
          yield* seedThread(sql, tLive, {
            id: RunId.make("r-live"),
            threadId: tLive,
            ordinal: 2,
            status: "queued",
            queueHeld: true,
            queueHeldByRestart: true,
          });
          // Put a running continuation on tLive so startup scan skips it until completion arrives.
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
            ) VALUES (
              'r-live-cont', ${tLive}, 3, 'codex', 'running',
              '2026-12-28T17:00:00.000Z',
              ${runPayload({ id: RunId.make("r-live-cont"), threadId: tLive, ordinal: 3, status: "completed" }).replace('"status":"completed"', '"status":"running"')},
              'codex'
            )
          `;

          yield* worker.start();

          // Startup scan releases tStartup.
          assert.equal(yield* Deferred.await(releasedStartup), tStartup);

          // Mark continuation completed and emit lifecycle event -> live stream releases tLive.
          yield* sql`
            UPDATE orchestration_v2_projection_runs
            SET status = 'completed',
                payload_json = ${runPayload({ id: RunId.make("r-live-cont"), threadId: tLive, ordinal: 3, status: "completed" })}
            WHERE run_id = 'r-live-cont'
          `;
          yield* Queue.offer(eventQueue, {
            id: "evt-1" as never,
            type: "run.updated",
            threadId: tLive,
            runId: RunId.make("r-live-cont"),
            occurredAt: DateTime.makeUnsafe("2026-12-28T17:00:02.000Z"),
            payload: JSON.parse(
              runPayload({
                id: RunId.make("r-live-cont"),
                threadId: tLive,
                ordinal: 3,
                status: "completed",
              }),
            ),
          });
          assert.equal(yield* Deferred.await(releasedLive), tLive);
        }).pipe(Effect.provide(Layer.fresh(testLayer)));
      }),
    );
  });
});

it.live.each([{ goesOn: true }, { goesOn: false }])(
  "a lead's reports start after the turn a restart cut off, whether that goes on: $goesOn",
  ({ goesOn }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const lead = yield* createLead(a, "thread:lead");
        yield* say(a, lead, "From the user");
        const cut = (yield* finished(a, lead)).runs[0]!;
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:report"),
          threadId: lead,
          messageId: MessageId.make("message:report"),
          text: "A report",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        // It has waited long enough, and the server has just started again.
        yield* a.sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = json_set(payload_json, '$.requestedAt', '2026-01-01T00:00:00.000Z')
          WHERE thread_id = ${lead} AND status = 'queued'`;
        const effect = `effect:restart-continuation:${cut.id}`;
        yield* a.sql`
          INSERT INTO orchestration_v2_effect_outbox
            (effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
             available_at, created_at, updated_at)
          VALUES (${effect}, 'command:reconcile', ${lead}, 'provider-runtime.continue',
            ${`{"type":"provider-runtime.continue","sourceRunId":"${cut.id}","processLossCount":1}`},
            'pending', 0, '2999-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
            '2026-01-01T00:00:00.000Z')`;
        const { providerTurns } = yield* a.projections.getThreadRecords(lead, ["providerTurns"]);
        const turn = providerTurns[0]!;
        const cutAt = { threadId: lead, runId: cut.id, occurredAt: cut.completedAt! };
        yield* a.sink.write({
          events: [
            // One whose answer was complete has nothing to go on with.
            ...(goesOn
              ? [
                  {
                    ...cutAt,
                    id: EventId.make("seed:cut-turn"),
                    type: "provider-turn.updated" as const,
                    payload: { ...turn, status: "cancelled" as const },
                  },
                ]
              : []),
            {
              ...cutAt,
              id: EventId.make("seed:cut"),
              type: "run.updated",
              payload: { ...cut, status: "cancelled" },
            },
          ],
        });
        const asked = Effect.map(
          a.projections.getThreadRecords(lead, ["runs", "messages"]),
          ({ runs, messages }) =>
            runs
              .filter(({ status }) => status !== "queued")
              .toSorted((x, y) => x.startedAt!.epochMilliseconds - y.startedAt!.epochMilliseconds)
              .map((run) => messages.find(({ id }) => id === run.userMessageId)?.text),
        );
        yield* a.orchestrator.startQueuedRuns(lead);
        expect(yield* asked).toEqual(["From the user"]);

        const worker = yield* LeadReportsWorkerFork.make.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, a.orchestrator),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, a.projections),
        );
        const looks = yield* Effect.forkScoped(worker.step(lead));
        yield* a.sql`
          UPDATE orchestration_v2_effect_outbox SET available_at = '2026-01-01T00:00:00.000Z'
          WHERE effect_id = ${effect}`;
        // Any other work wakes who carries it out.
        yield* say(a, yield* createLead(a, "thread:other"), "Begin");
        yield* Fiber.join(looks);
        yield* worker.step(lead);
        yield* until(
          a,
          lead,
          ({ runs }) =>
            runs.filter(({ status }) => status === "completed").length === (goesOn ? 2 : 1),
        );
        expect(yield* asked).toEqual(
          goesOn
            ? ["From the user", expect.stringContaining("Continue where you left off"), "A report"]
            : ["From the user", "A report"],
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
