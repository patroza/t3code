import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makeMessage,
  makeNode,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";
import { FORK_DEFAULT_COLLECT_WINDOW_MS } from "./ProviderCommitBatchWindowFork.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const driver = ProviderDriverKind.make("codex");
const baseNow = DateTime.makeUnsafe("2026-12-23T12:00:00.000Z");

function makeSnapshotEvent(
  threadId: ThreadId,
  itemId: string,
  text: string,
  status: "running" | "completed" = "running",
): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "turn_item.updated",
    driver,
    turnItem: makeTurnItem(threadId, TurnItemId.make(itemId), baseNow, {
      type: "command_execution",
      runId: RunId.make(`run:${threadId}`),
      nodeId: NodeId.make(`node:${threadId}`),
      providerThreadId: ProviderThreadId.make(`pt:${threadId}`),
      ordinal: 1,
      status,
      input: "ls",
      output: text,
      completedAt: status === "completed" ? baseNow : null,
    }),
  };
}

function makeApprovalEvent(threadId: ThreadId): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "runtime_request.updated",
    driver,
    runtimeRequest: {
      id: "req-1" as never,
      threadId,
      runId: RunId.make(`run:${threadId}`),
      nodeId: NodeId.make(`node:${threadId}`),
      providerThreadId: ProviderThreadId.make(`pt:${threadId}`),
      kind: "approval",
      status: "pending",
      title: "Approve command",
      detail: null,
      payload: {},
      createdAt: baseNow,
      updatedAt: baseNow,
      resolvedAt: null,
    },
  } as unknown as ProviderAdapter.ProviderAdapterEvent;
}

describe("ProviderCommitBatchWindowFork", () => {
  it.effect(
    "collects snapshots across streams into one batch and coalesces same-entity updates within 150 ms",
    () =>
      Effect.gen(function* () {
        const commits: Array<Array<string>> = [];
        let currentCommit: Array<string> = [];
        const coordinator = yield* ProviderCommitBatch.make(
          (work) =>
            Effect.suspend(() => {
              currentCommit = [];
              return work.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    commits.push(currentCommit);
                  }),
                ),
              );
            }),
          true,
          (work) => work,
          () => false,
          FORK_DEFAULT_COLLECT_WINDOW_MS,
        );

        const q1 = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const q2 = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const t1 = ThreadId.make("thread-1");
        const t2 = ThreadId.make("thread-2");

        const primed = yield* Deferred.make<void>();
        const flushed = yield* Deferred.make<void>();
        const process = (label: string) => (ev: ProviderAdapter.ProviderAdapterEvent) =>
          Effect.gen(function* () {
            if (ev.type === "turn_item.updated" && ev.turnItem.type === "command_execution") {
              currentCommit.push(`${label}:${ev.turnItem.output}`);
              if (ev.turnItem.output === "chunk-0") yield* Deferred.succeed(primed, undefined);
              if (ev.turnItem.output === "chunk-3") yield* Deferred.succeed(flushed, undefined);
            }
          });

        const f1 = yield* coordinator
          .consume(Stream.fromQueue(q1), process("t1"), Effect.succeed(false))
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const f2 = yield* coordinator
          .consume(Stream.fromQueue(q2), process("t2"), Effect.succeed(false))
          .pipe(Effect.forkScoped({ startImmediately: true }));

        // First snapshot after idle commits immediately (0 ms leading edge).
        yield* Queue.offer(q1, makeSnapshotEvent(t1, "item-1", "chunk-0"));
        yield* Deferred.await(primed);
        yield* coordinator.barrier(Effect.void);
        assert.deepEqual(commits, [["t1:chunk-0"]]);

        // Subsequent snapshots within 150 ms collect into ONE commit and coalesce same-entity updates.
        yield* TestClock.adjust(Duration.millis(20));
        yield* Queue.offer(q1, makeSnapshotEvent(t1, "item-1", "chunk-1"));
        yield* TestClock.adjust(Duration.millis(40));
        yield* Queue.offer(q1, makeSnapshotEvent(t1, "item-1", "chunk-2"));
        yield* Queue.offer(q2, makeSnapshotEvent(t2, "item-2", "other-1"));
        yield* TestClock.adjust(Duration.millis(40));
        yield* Queue.offer(q1, makeSnapshotEvent(t1, "item-1", "chunk-3"));

        // Still inside the 150 ms window (100 ms elapsed): not committed yet.
        assert.equal(commits.length, 1);

        // Advance past the 150 ms window: all updates coalesce into ONE commit
        // (t2 ranks ahead of t1 via round-robin servedAt because t1 was just served).
        yield* TestClock.adjust(Duration.millis(50));
        yield* Deferred.await(flushed);
        yield* coordinator.barrier(Effect.void);
        assert.deepEqual(commits, [["t1:chunk-0"], ["t2:other-1", "t1:chunk-3"]]);

        yield* Fiber.interrupt(f1);
        yield* Fiber.interrupt(f2);
      }),
  );

  it.effect(
    "flushes immediately (0 ms) and in order when a tool result, approval, or user message arrives mid-window",
    () =>
      Effect.gen(function* () {
        const order: Array<string> = [];
        const coordinator = yield* ProviderCommitBatch.make(
          (work) => work,
          true,
          (work) => work,
          () => false,
          FORK_DEFAULT_COLLECT_WINDOW_MS,
        );

        const q = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const threadId = ThreadId.make("thread-urgent");

        const primed = yield* Deferred.make<void>();
        const toolDone = yield* Deferred.make<void>();
        const approvalDone = yield* Deferred.make<void>();
        const finishedMsgDone = yield* Deferred.make<void>();

        const consumer = yield* coordinator
          .consume(
            Stream.fromQueue(q),
            (ev) =>
              Effect.gen(function* () {
                if (ev.type === "turn_item.updated" && ev.turnItem.type === "command_execution") {
                  order.push(`tool:${ev.turnItem.status}:${ev.turnItem.output}`);
                  if (ev.turnItem.output === "prime") yield* Deferred.succeed(primed, undefined);
                  if (ev.turnItem.status === "completed")
                    yield* Deferred.succeed(toolDone, undefined);
                } else {
                  order.push(`control:${ev.type}`);
                  if (ev.type === "message.updated") {
                    yield* Deferred.succeed(finishedMsgDone, undefined);
                  } else {
                    yield* Deferred.succeed(approvalDone, undefined);
                  }
                }
              }),
            Effect.succeed(false),
            // Completed tool results are non-batchable controls; finished assistant messages are batchable snapshots.
            (ev) =>
              Effect.succeed(
                ev.type === "message.updated" ||
                  (ev.type === "turn_item.updated" && ev.turnItem.status === "running"),
              ),
            { threadId, delegated: false },
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));

        // Prime the leading edge so the next snapshots sit inside the 150 ms window.
        yield* Queue.offer(q, makeSnapshotEvent(threadId, "tool-0", "prime", "running"));
        yield* Deferred.await(primed);
        yield* coordinator.barrier(Effect.void);
        assert.deepEqual(order, ["tool:running:prime"]);

        // 1. Mid-window tool result (non-batchable): flushes immediately at t=40 ms, in order.
        yield* Queue.offer(q, makeSnapshotEvent(threadId, "tool-1", "partial", "running"));
        yield* TestClock.adjust(Duration.millis(40));
        assert.equal(order.length, 1);

        yield* Queue.offer(q, makeSnapshotEvent(threadId, "tool-1", "done", "completed"));
        yield* Deferred.await(toolDone);
        assert.deepEqual(order, [
          "tool:running:prime",
          "tool:running:partial",
          "tool:completed:done",
        ]);

        // 2. Mid-window approval control event: flushes immediately at t+40 ms, in order.
        yield* Queue.offer(q, makeSnapshotEvent(threadId, "tool-2", "before-approval", "running"));
        yield* TestClock.adjust(Duration.millis(40));
        assert.equal(order.length, 3);

        yield* Queue.offer(q, makeApprovalEvent(threadId));
        yield* Deferred.await(approvalDone);
        assert.deepEqual(order, [
          "tool:running:prime",
          "tool:running:partial",
          "tool:completed:done",
          "tool:running:before-approval",
          "control:runtime_request.updated",
        ]);

        // 3. Mid-window finished answer (batchable snapshot with status="completed"): flushes immediately at t+40 ms.
        yield* Queue.offer(q, makeSnapshotEvent(threadId, "tool-2b", "streaming-half", "running"));
        yield* TestClock.adjust(Duration.millis(40));
        assert.equal(order.length, 5);

        const finishedMsg: ProviderAdapter.ProviderAdapterEvent = {
          type: "message.updated",
          driver,
          message: makeMessage(threadId, MessageId.make("msg-finished"), baseNow, {
            role: "assistant",
            runId: RunId.make(`run:${threadId}`),
            nodeId: NodeId.make(`node:${threadId}`),
            text: "final answer",
            streaming: false,
          }),
        };
        yield* Queue.offer(q, finishedMsg);
        yield* Deferred.await(finishedMsgDone);
        assert.equal(order.at(-1), "control:message.updated");

        // 4. Mid-window user message command (barrier): flushes immediately at t+40 ms, in order.
        yield* Queue.offer(q, makeSnapshotEvent(threadId, "tool-3", "before-user-msg", "running"));
        yield* TestClock.adjust(Duration.millis(40));
        assert.equal(order.length, 7);

        yield* coordinator.barrier(
          Effect.sync(() => {
            order.push("command:user-message");
          }),
          [threadId],
          "command",
        );
        assert.deepEqual(order, [
          "tool:running:prime",
          "tool:running:partial",
          "tool:completed:done",
          "tool:running:before-approval",
          "control:runtime_request.updated",
          "tool:running:streaming-half",
          "control:message.updated",
          "tool:running:before-user-msg",
          "command:user-message",
        ]);

        yield* Fiber.interrupt(consumer);
      }),
  );

  it.effect("handles Stop and steering commands during an active collection window", () =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const coordinator = yield* ProviderCommitBatch.make(
        (work) => work,
        true,
        (work) => work,
        () => false,
        FORK_DEFAULT_COLLECT_WINDOW_MS,
      );
      const threadId = ThreadId.make("thread-stop-steer");
      const q = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const primed = yield* Deferred.make<void>();
      const consumer = yield* coordinator
        .consume(
          Stream.fromQueue(q),
          (ev) =>
            Effect.gen(function* () {
              if (ev.type === "turn_item.updated" && ev.turnItem.type === "command_execution") {
                order.push(`snap:${ev.turnItem.output}`);
                if (ev.turnItem.output === "prime") yield* Deferred.succeed(primed, undefined);
              }
            }),
          Effect.succeed(false),
          Effect.succeed(true),
          { threadId, delegated: false },
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));

      // Prime leading edge so subsequent snapshot waits in the window.
      yield* Queue.offer(q, makeSnapshotEvent(threadId, "item-s", "prime", "running"));
      yield* Deferred.await(primed);
      yield* coordinator.barrier(Effect.void);
      assert.deepEqual(order, ["snap:prime"]);

      // Steering during a window flushes queued snapshot immediately and preserves order.
      yield* Queue.offer(q, makeSnapshotEvent(threadId, "item-s", "before-steer", "running"));
      yield* TestClock.adjust(Duration.millis(30));
      assert.deepEqual(order, ["snap:prime"]);
      yield* coordinator.barrier(
        Effect.sync(() => {
          order.push("command:steer");
        }),
        [threadId],
        "command",
      );
      assert.deepEqual(order, ["snap:prime", "snap:before-steer", "command:steer"]);

      // Stop interrupts the stream mid-window without hanging; Stop command commits immediately.
      yield* Queue.offer(q, makeSnapshotEvent(threadId, "item-s", "during-stop", "running"));
      yield* TestClock.adjust(Duration.millis(30));
      yield* Fiber.interrupt(consumer);
      yield* coordinator.barrier(
        Effect.sync(() => {
          order.push("command:stop");
        }),
        [threadId],
        "command",
      );
      assert.equal(order.at(-1), "command:stop");
    }),
  );

  it.effect(
    "retries a transient failed commit from unit 0 without losing any snapshot in the collected batch",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const committed: Array<string> = [];
        const coordinator = yield* ProviderCommitBatch.make(
          (work) =>
            Effect.suspend(() => {
              const staged: Array<string> = [];
              attempts++;
              const attempt = attempts;
              return work.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (attempt === 1) return;
                    committed.push(...staged);
                  }),
                ),
                Effect.flatMap(() =>
                  attempt === 1
                    ? Effect.fail(
                        new ProviderCommitBatch.CommitBatchError({ cause: "SQLITE_BUSY" }),
                      )
                    : Effect.void,
                ),
              );
            }).pipe(
              Effect.retry({
                times: 1,
              }),
            ),
          true,
          (work) => work,
          () => false,
          FORK_DEFAULT_COLLECT_WINDOW_MS,
        );

        const executed: Array<string> = [];
        const q1 = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const q2 = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const t1 = ThreadId.make("retry-t1");
        const t2 = ThreadId.make("retry-t2");

        const primed = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const makeProcess = (label: string) => (ev: ProviderAdapter.ProviderAdapterEvent) =>
          Effect.gen(function* () {
            if (ev.type === "turn_item.updated" && ev.turnItem.type === "command_execution") {
              if (ev.turnItem.output === "prime") {
                yield* Deferred.succeed(primed, undefined);
                return;
              }
              executed.push(`${label}:${ev.turnItem.output}`);
              if (attempts === 2) {
                committed.push(`${label}:${ev.turnItem.output}`);
                if (ev.turnItem.output === "v2") yield* Deferred.succeed(retried, undefined);
              }
            }
          });

        const f1 = yield* coordinator
          .consume(Stream.fromQueue(q1), makeProcess("t1"), Effect.succeed(false))
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const f2 = yield* coordinator
          .consume(Stream.fromQueue(q2), makeProcess("t2"), Effect.succeed(false))
          .pipe(Effect.forkScoped({ startImmediately: true }));

        // Prime leading edge so the next batch collects across both streams.
        yield* Queue.offer(q1, makeSnapshotEvent(t1, "i0", "prime"));
        yield* Deferred.await(primed);
        yield* coordinator.barrier(Effect.void);

        // Reset counters for the collected batch under test.
        attempts = 0;
        executed.length = 0;
        committed.length = 0;

        yield* Queue.offer(q1, makeSnapshotEvent(t1, "i1", "v1"));
        yield* Queue.offer(q1, makeSnapshotEvent(t1, "i1", "v2"));
        yield* Queue.offer(q2, makeSnapshotEvent(t2, "i2", "u1"));
        yield* TestClock.adjust(Duration.millis(FORK_DEFAULT_COLLECT_WINDOW_MS));
        yield* Deferred.await(retried);
        yield* coordinator.barrier(Effect.void);

        assert.equal(attempts, 2);
        // Both attempts ran the full batch; final committed state has every unit once.
        assert.deepEqual(executed, ["t2:u1", "t1:v2", "t2:u1", "t1:v2"]);
        assert.deepEqual(committed, ["t2:u1", "t1:v2"]);

        yield* Fiber.interrupt(f1);
        yield* Fiber.interrupt(f2);
      }),
  );

  it.effect(
    "adds at most 150 ms to what a watching client sees and preserves EventSink sequence and ProjectionStore reads",
    () =>
      Effect.gen(function* () {
        const database = SqlitePersistence.layerMemory;
        const eventStoreLayer = EventStore.layer.pipe(Layer.provideMerge(database));
        const projectionStoreLayer = ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provideMerge(database),
        );
        const stores = Layer.mergeAll(
          database,
          eventStoreLayer,
          projectionStoreLayer,
          ProjectStore.layer.pipe(Layer.provideMerge(database)),
          TurnItemPositionStore.layer.pipe(Layer.provideMerge(database)),
          EffectOutbox.layer.pipe(Layer.provideMerge(database)),
          CommandReceiptStore.layer.pipe(Layer.provideMerge(database)),
          ThreadViewers.layer,
        );
        const fullLayer = EventSink.layer.pipe(Layer.provideMerge(stores));

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("watch-thread");
          const ptId = ProviderThreadId.make("watch-pt");
          const runId = RunId.make("watch-run");
          const nodeId = NodeId.make("watch-node");
          const userMsgId = MessageId.make("watch-umsg");
          const itemId = TurnItemId.make("watch-item");

          yield* sink.write({
            events: [
              threadCreatedEvent(
                "w-th",
                makeThread(threadId, baseNow, {
                  projectId: ProjectId.make("proj-watch"),
                  activeProviderThreadId: ptId,
                }),
              ),
              providerThreadUpdatedEvent(
                "w-pt",
                makeProviderThread(threadId, ptId, baseNow),
                baseNow,
              ),
              runEvent(
                "w-run",
                "run.created",
                makeRun(threadId, runId, baseNow, {
                  providerThreadId: ptId,
                  userMessageId: userMsgId,
                  rootNodeId: nodeId,
                  status: "running",
                }),
                baseNow,
              ),
              nodeUpdatedEvent(
                "w-node",
                makeNode(threadId, nodeId, baseNow, {
                  runId,
                  providerThreadId: ptId,
                  status: "running",
                }),
                baseNow,
              ),
            ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>,
          });

          const q = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const firstDeliveredAt = yield* Deferred.make<number>();
          const secondDeliveredAt = yield* Deferred.make<number>();

          const consumer = yield* sink
            .consumeProviderEvents(
              Stream.fromQueue(q),
              (ev) =>
                Effect.gen(function* () {
                  if (ev.type !== "turn_item.updated" || ev.turnItem.type !== "command_execution")
                    return;
                  yield* sink.write({
                    events: [
                      turnItemUpdatedEvent(`w-ti-${ev.turnItem.output}`, ev.turnItem, baseNow),
                    ],
                  });
                  const nowMs = yield* Clock.currentTimeMillis;
                  if (ev.turnItem.output === "first-chunk") {
                    yield* Deferred.succeed(firstDeliveredAt, nowMs);
                  } else if (ev.turnItem.output === "second-chunk") {
                    yield* Deferred.succeed(secondDeliveredAt, nowMs);
                  }
                }),
              Effect.succeed(false),
              Effect.succeed(true),
              { threadId, delegated: false },
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));

          // Leading edge: first chunk arrives with 0 ms added latency.
          const firstEnqueuedAt = yield* Clock.currentTimeMillis;
          yield* Queue.offer(q, makeSnapshotEvent(threadId, itemId, "first-chunk", "running"));
          yield* TestClock.adjust(Duration.millis(0));
          assert.equal((yield* Deferred.await(firstDeliveredAt)) - firstEnqueuedAt, 0);

          // Steady state: second chunk immediately after commits in <= 150 ms.
          const secondEnqueuedAt = yield* Clock.currentTimeMillis;
          yield* Queue.offer(q, makeSnapshotEvent(threadId, itemId, "second-chunk", "running"));
          yield* TestClock.adjust(Duration.millis(FORK_DEFAULT_COLLECT_WINDOW_MS));
          const addedLatencyMs = (yield* Deferred.await(secondDeliveredAt)) - secondEnqueuedAt;

          assert.isAtMost(addedLatencyMs, FORK_DEFAULT_COLLECT_WINDOW_MS);
          assert.equal(addedLatencyMs, FORK_DEFAULT_COLLECT_WINDOW_MS);

          // ProjectionStore sees the exact committed item immediately after commit.
          const storedItem = yield* projections.getTurnItem({ threadId, itemId });
          assert.isNotNull(storedItem);
          assert.equal(
            storedItem?.type === "command_execution" ? storedItem.output : undefined,
            "second-chunk",
          );

          yield* Fiber.interrupt(consumer);
        }).pipe(Effect.provide(fullLayer));
      }),
  );
});
