import {
  CommandId,
  EventId,
  IsoDateTime,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2QuotaHold } from "@t3tools/contracts/quotaHoldFork";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import {
  LONG_HOLD_NOTIFY_MS,
  MIN_VISIBLE_HOLD_MS,
  VERY_LONG_HOLD_MS,
  clearRemoteQuotaHold,
  computePendingQuotaHold,
  formatHoldDuration,
  layerReactor,
  notifyParentOfQuotaHold,
  quotaHoldField,
  quotaHoldWakeMessage,
  syncRemoteQuotaHold,
  withQuotaHoldSlot,
} from "./DelegateQuotaHoldFork.ts";
import * as EventSink from "./EventSink.ts";
import {
  isStaleQuotaHoldWake,
  isUnreadReport,
  isUrgent,
  leadReportRoute,
} from "./LeadReportsFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const parentThreadId = ThreadId.make("thread:parent");
const childThreadId = ThreadId.make("thread:child");
const providerThreadId = ProviderThreadId.make("provider-thread:1");
const taskId = NodeId.make("node:task-1");

const isoAt = (ms: number) => IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));

describe("DelegateQuotaHoldFork", () => {
  it.effect(
    "holds a delegated launch until quota refill, reports the hold, and clears it on start",
    () =>
      Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const instance = ProviderInstanceId.make("antigravity-alpha");
        const now = yield* Clock.currentTimeMillis;
        // Upstream refuses a launch that would wait more than 5 minutes.
        const refillMs = now + 4 * 60_000;
        const resetAt = isoAt(refillMs);

        yield* launches.observe(instance, {
          id: TurnItemId.make("err:quota"),
          providerThreadId,
          startedAt: yield* DateTime.now,
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "usage_limit",
            message: "quota exhausted",
            retryable: true,
            resetAt,
          },
          updatedAt: yield* DateTime.now,
        });

        const observedHolds: Array<OrchestrationV2QuotaHold | undefined> = [];
        let started = false;
        const attempt = RunAttemptId.make("attempt:1");
        const fiber = yield* Effect.gen(function* () {
          const { valid } = yield* launches.acquire(instance, parentThreadId, attempt, {
            capacity: 2,
            release: Effect.void,
            onQuotaHold: (hold) =>
              Effect.sync(() => {
                observedHolds.push(hold);
              }),
          });
          assert.isTrue(yield* valid);
          started = true;
          yield* launches.finish(attempt, true);
        }).pipe(Effect.scoped, Effect.forkScoped);

        yield* TestClock.adjust("1 second");
        assert.isFalse(started);
        assert.deepEqual(observedHolds, [
          {
            account: TrimmedNonEmptyString.make("antigravity-alpha"),
            resetAt: IsoDateTime.make(resetAt),
          },
        ]);

        // Still held before refill
        yield* TestClock.adjust("3 minutes");
        assert.isFalse(started);
        assert.equal(observedHolds.length, 1);

        // Starts automatically at refill and clears the hold
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);
        assert.isTrue(started);
        assert.deepEqual(observedHolds, [
          {
            account: TrimmedNonEmptyString.make("antigravity-alpha"),
            resetAt: IsoDateTime.make(resetAt),
          },
          undefined,
        ]);
      }).pipe(
        Effect.provide(
          DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        ),
      ),
  );

  it.effect("shows nothing for short waits and clears hold on cancellation", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex-short");
      const now = yield* Clock.currentTimeMillis;

      // 15-second quota reset (under MIN_VISIBLE_HOLD_MS): silent
      yield* launches.observe(instance, {
        id: TurnItemId.make("err:short"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        status: "failed",
        failure: {
          class: "usage_limit",
          code: "usage_limit",
          message: "quota exhausted",
          retryable: true,
          resetAt: isoAt(now + 15_000),
        },
        updatedAt: yield* DateTime.now,
      });

      const shortHolds: Array<OrchestrationV2QuotaHold | undefined> = [];
      const shortFiber = yield* Effect.gen(function* () {
        const { valid } = yield* launches.acquire(
          instance,
          parentThreadId,
          RunAttemptId.make("attempt:short"),
          {
            capacity: 2,
            release: Effect.void,
            onQuotaHold: (hold) =>
              Effect.sync(() => {
                shortHolds.push(hold);
              }),
          },
        );
        assert.isTrue(yield* valid);
      }).pipe(Effect.scoped, Effect.forkScoped);

      yield* TestClock.adjust("16 seconds");
      yield* Fiber.join(shortFiber);
      assert.deepEqual(
        shortHolds.filter((hold) => hold !== undefined),
        [],
      );

      // Longer hold interrupted (cancelled): clears hold via acquireRelease finalizer
      const now2 = yield* Clock.currentTimeMillis;
      const longReset = isoAt(now2 + 4 * 60_000);
      yield* launches.observe(instance, {
        id: TurnItemId.make("err:long"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        status: "failed",
        failure: {
          class: "usage_limit",
          code: "usage_limit",
          message: "quota exhausted",
          retryable: true,
          resetAt: longReset,
        },
        updatedAt: yield* DateTime.now,
      });

      const cancelHolds: Array<OrchestrationV2QuotaHold | undefined> = [];
      const cancelFiber = yield* launches
        .acquire(instance, parentThreadId, RunAttemptId.make("attempt:cancel"), {
          capacity: 2,
          release: Effect.void,
          onQuotaHold: (hold) =>
            Effect.sync(() => {
              cancelHolds.push(hold);
            }),
        })
        .pipe(Effect.scoped, Effect.forkScoped);

      yield* TestClock.adjust("1 second");
      assert.equal(cancelHolds.length, 1);
      assert.equal(cancelHolds[0]?.resetAt, longReset);

      yield* Fiber.interrupt(cancelFiber);
      assert.equal(cancelHolds.length, 2);
      assert.isUndefined(cancelHolds[1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
  );

  it.effect("reports per-model quota holds and updates when deadline changes", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("claude-beta");
      const now = yield* Clock.currentTimeMillis;
      const firstReset = isoAt(now + 2 * 60_000);
      const extendedReset = isoAt(now + 4 * 60_000);

      yield* launches.observe(
        instance,
        {
          id: TurnItemId.make("err:model-1"),
          providerThreadId,
          startedAt: yield* DateTime.now,
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "usage_limit",
            message: "model quota exhausted",
            retryable: true,
          },
          updatedAt: yield* DateTime.now,
        },
        {
          timedRetries: new Map(),
          model: "claude-opus-4-6",
          modelCooldown: { model: "claude-opus-4-6", resetAt: firstReset },
        },
      );

      const holds: Array<OrchestrationV2QuotaHold | undefined> = [];
      const fiber = yield* launches
        .acquire(
          instance,
          parentThreadId,
          RunAttemptId.make("attempt:model"),
          {
            capacity: 2,
            release: Effect.void,
            onQuotaHold: (hold) =>
              Effect.sync(() => {
                holds.push(hold);
              }),
          },
          "claude-opus-4-6",
        )
        .pipe(Effect.scoped, Effect.forkScoped);

      yield* TestClock.adjust("1 second");
      assert.deepEqual(holds, [
        {
          account: TrimmedNonEmptyString.make("claude-beta"),
          resetAt: IsoDateTime.make(firstReset),
          model: TrimmedNonEmptyString.make("claude-opus-4-6"),
        },
      ]);

      // Deadline extends to 4 minutes -> updated hold emitted
      yield* launches.observe(
        instance,
        {
          id: TurnItemId.make("err:model-2"),
          providerThreadId,
          startedAt: yield* DateTime.now,
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "usage_limit",
            message: "model quota exhausted",
            retryable: true,
          },
          updatedAt: yield* DateTime.now,
        },
        {
          timedRetries: new Map(),
          model: "claude-opus-4-6",
          modelCooldown: { model: "claude-opus-4-6", resetAt: extendedReset },
        },
      );

      yield* TestClock.adjust("1 second");
      assert.equal(holds.length, 2);
      assert.equal(holds[1]?.resetAt, extendedReset);

      yield* Fiber.interrupt(fiber);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
  );

  it("stays silent during the startup probe and enforces wake thresholds and model wording", () => {
    const now = Date.parse("2026-12-29T03:24:00.000Z");

    // During the 30s startup probe after a restart without a confirmed reset -> show nothing, tell nobody
    assert.isUndefined(
      computePendingQuotaHold({
        account: {
          quota: { reset: 0, probeUntil: now + 20_000 },
          modelResets: new Map(),
        },
        model: undefined,
        now,
        accountLabel: "Account Alpha",
      }),
    );

    // Under 30s -> no visible hold
    assert.isUndefined(
      computePendingQuotaHold({
        account: {
          quota: { reset: now + MIN_VISIBLE_HOLD_MS },
          modelResets: new Map(),
        },
        model: undefined,
        now,
        accountLabel: "Account Alpha",
      }),
    );

    // <= 10 minutes -> no parent wake
    const shortWake = quotaHoldWakeMessage({
      taskId,
      hold: {
        account: TrimmedNonEmptyString.make("Account Alpha"),
        resetAt: isoAt(now + LONG_HOLD_NOTIFY_MS),
      },
      now,
    });
    assert.isNull(shortWake);

    // 52 minutes -> long-hold wake with refill time and task_cancel hint
    const mediumWake = quotaHoldWakeMessage({
      taskId,
      hold: {
        account: TrimmedNonEmptyString.make("Account Alpha"),
        resetAt: isoAt(now + 52 * 60_000),
      },
      now,
    });
    assert.isNotNull(mediumWake);
    assert.include(mediumWake!.text, "account Account Alpha");
    assert.include(mediumWake!.text, "52m");
    assert.include(mediumWake!.text, "task_cancel");

    // Single-model hold names the model instead of blaming the whole account
    const modelWake = quotaHoldWakeMessage({
      taskId,
      hold: {
        account: TrimmedNonEmptyString.make("Account Alpha"),
        resetAt: isoAt(now + 52 * 60_000),
        model: TrimmedNonEmptyString.make("claude-opus-4-6"),
      },
      now,
    });
    assert.isNotNull(modelWake);
    assert.include(modelWake!.text, "model claude-opus-4-6 on account Account Alpha");
    assert.include(modelWake!.text, "another model or account");

    // > 6 hours (weekly quota) -> immediate cannot-start warning
    const weeklyWake = quotaHoldWakeMessage({
      taskId,
      hold: {
        account: TrimmedNonEmptyString.make("Account Alpha"),
        resetAt: isoAt(now + VERY_LONG_HOLD_MS + 3_600_000),
      },
      now,
    });
    assert.isNotNull(weeklyWake);
    assert.include(weeklyWake!.text, "cannot start");
    assert.include(weeklyWake!.text, "still held");
    assert.include(weeklyWake!.text, "task_cancel");

    // Unknown reset time -> immediate cannot-start warning
    const unknownWake = quotaHoldWakeMessage({
      taskId,
      hold: {
        account: TrimmedNonEmptyString.make("Account Alpha"),
        resetAt: null,
      },
      now,
    });
    assert.isNotNull(unknownWake);
    assert.include(unknownWake!.text, "cannot start");
    assert.include(unknownWake!.text, "reset time is unknown");
    assert.include(unknownWake!.text, "task_cancel");

    assert.equal(formatHoldDuration(52 * 60_000), "52m");
    assert.equal(formatHoldDuration(135 * 60_000), "2h 15m");
    assert.equal(formatHoldDuration(52 * 60 * 60_000), "2d 4h");
  });

  it("exposes quotaHoldField only while a run is starting", () => {
    const hold: OrchestrationV2QuotaHold = {
      account: TrimmedNonEmptyString.make("Account Alpha"),
      resetAt: IsoDateTime.make("2026-12-29T04:16:00.000Z"),
    };
    assert.deepEqual(quotaHoldField({ status: "starting", quotaHold: hold }), { quotaHold: hold });
    assert.deepEqual(quotaHoldField({ status: "running", quotaHold: hold }), {});
    assert.deepEqual(quotaHoldField({ status: "cancelled", quotaHold: hold }), {});
    assert.deepEqual(quotaHoldField({ status: "starting", quotaHold: undefined }), {});
  });

  it.effect(
    "uses a deterministic commandId per hold so deadline changes and restarts notify at most once, and supports remote holds",
    () =>
      Effect.gen(function* () {
        const now = Date.parse("2026-12-29T03:24:00.000Z");
        const dispatched: Array<{ commandId: string; type: string; text?: string }> = [];
        const seenCommands = new Set<string>();
        const dispatch = ((command: { commandId: string; type: string; text?: string }) =>
          Effect.sync(() => {
            if (seenCommands.has(command.commandId)) return {};
            seenCommands.add(command.commandId);
            dispatched.push({
              commandId: command.commandId,
              type: command.type,
              ...(command.text === undefined ? {} : { text: command.text }),
            });
            return {};
          })) as unknown as Parameters<typeof notifyParentOfQuotaHold>[0]["dispatch"];

        const projections = {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { archivedAt: null, deletedAt: null },
              subagents: [
                {
                  id: taskId,
                  origin: "app_owned",
                  status: "running",
                  completionDelivery: undefined,
                },
              ],
              runs: [],
            }),
        } as unknown as Parameters<typeof notifyParentOfQuotaHold>[0]["projections"];

        const runId = RunId.make("run:held-1");
        // First: 5-minute hold -> silent
        yield* notifyParentOfQuotaHold({
          dispatch,
          projections,
          parentThreadId,
          taskId,
          childThreadId,
          runKey: runId,
          hold: {
            account: TrimmedNonEmptyString.make("Account Alpha"),
            resetAt: isoAt(now + 5 * 60_000),
          },
          now,
        });
        assert.equal(dispatched.length, 0);

        // Deadline changes to 45 minutes -> wakes parent once
        yield* notifyParentOfQuotaHold({
          dispatch,
          projections,
          parentThreadId,
          taskId,
          childThreadId,
          runKey: runId,
          hold: {
            account: TrimmedNonEmptyString.make("Account Alpha"),
            resetAt: isoAt(now + 45 * 60_000),
          },
          now,
        });
        assert.equal(dispatched.length, 1);

        // Deadline shifts again or server restarts -> same commandId, no second wake
        yield* notifyParentOfQuotaHold({
          dispatch,
          projections,
          parentThreadId,
          taskId,
          childThreadId,
          runKey: runId,
          hold: {
            account: TrimmedNonEmptyString.make("Account Alpha"),
            resetAt: isoAt(now + 55 * 60_000),
          },
          now,
        });
        assert.equal(dispatched.length, 1);

        // Remote child hold on a linked machine notifies parent too
        yield* syncRemoteQuotaHold({
          dispatch,
          projections,
          parentThreadId,
          taskId,
          runKey: "remote-thread:run-9",
          status: "starting",
          quotaHold: {
            account: TrimmedNonEmptyString.make("Remote Account"),
            resetAt: null,
          },
        });
        assert.equal(dispatched.length, 2);
        assert.include(dispatched[1]!.text ?? "", "Remote Account");
        assert.include(dispatched[1]!.text ?? "", "reset time is unknown");
      }),
  );

  it.effect(
    "uses conditional writeIfRunCurrent against real EventSink/ProjectionStore so concurrent cancel or start is never overwritten",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:cond-write");
        const instanceId = ProviderInstanceId.make("antigravity-alpha");
        const modelSelection = { instanceId, model: "gemini-4-neon" };

        yield* eventSink.write({
          events: [
            threadCreatedEvent(
              "cond:thread",
              makeThread(threadId, now, {
                projectId: ProjectId.make("project:cond"),
                title: "Child",
                modelSelection,
              }),
            ),
          ],
        });

        const hold: OrchestrationV2QuotaHold = {
          account: TrimmedNonEmptyString.make("Account Alpha"),
          resetAt: IsoDateTime.make("2026-12-29T04:16:00.000Z"),
        };

        // Case 1: run cancelled between projectionStore.getRun and eventSink.writeIfRunCurrent
        const run1Id = RunId.make("run:cond-cancel");
        const attempt1Id = RunAttemptId.make("attempt:cond-cancel");
        const run1 = makeRun(threadId, run1Id, now, {
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          activeAttemptId: attempt1Id,
          status: "starting",
        });
        yield* eventSink.write({ events: [runEvent("cond:run1", "run.created", run1)] });

        const cancelInBetweenAllocator: IdAllocator.IdAllocatorV2["Service"] = {
          ...idAllocator,
          allocate: {
            ...idAllocator.allocate,
            event: (args) =>
              Effect.gen(function* () {
                yield* eventSink
                  .write({
                    events: [
                      runEvent("cond:run1-cancelled", "run.updated", {
                        ...run1,
                        status: "cancelled",
                        completedAt: now,
                      }),
                    ],
                  })
                  .pipe(Effect.orDie);
                return yield* idAllocator.allocate.event(args);
              }),
          },
        };

        const slot1 = withQuotaHoldSlot(
          { capacity: 1, release: Effect.void },
          {
            eventSink,
            projectionStore,
            idAllocator: cancelInBetweenAllocator,
            threadId,
            runId: run1Id,
            attemptId: attempt1Id,
          },
        );
        yield* slot1.onQuotaHold!(hold);
        const afterCancel = yield* projectionStore.getRun(threadId, run1Id);
        assert.equal(afterCancel?.status, "cancelled");
        assert.isUndefined(afterCancel?.quotaHold);

        // Case 2: run starts ("running") between projectionStore.getRun and clearing the hold
        const run2Id = RunId.make("run:cond-start");
        const attempt2Id = RunAttemptId.make("attempt:cond-start");
        const run2 = makeRun(threadId, run2Id, now, {
          ordinal: 2,
          providerInstanceId: instanceId,
          modelSelection,
          activeAttemptId: attempt2Id,
          status: "starting",
          quotaHold: hold,
        });
        yield* eventSink.write({ events: [runEvent("cond:run2", "run.created", run2)] });

        const startInBetweenAllocator: IdAllocator.IdAllocatorV2["Service"] = {
          ...idAllocator,
          allocate: {
            ...idAllocator.allocate,
            event: (args) =>
              Effect.gen(function* () {
                yield* eventSink
                  .write({
                    events: [
                      runEvent("cond:run2-running", "run.updated", {
                        ...run2,
                        status: "running",
                        startedAt: now,
                      }),
                    ],
                  })
                  .pipe(Effect.orDie);
                return yield* idAllocator.allocate.event(args);
              }),
          },
        };

        const slot2 = withQuotaHoldSlot(
          { capacity: 1, release: Effect.void },
          {
            eventSink,
            projectionStore,
            idAllocator: startInBetweenAllocator,
            threadId,
            runId: run2Id,
            attemptId: attempt2Id,
          },
        );
        yield* slot2.onQuotaHold!(undefined);
        const afterStart = yield* projectionStore.getRun(threadId, run2Id);
        assert.equal(afterStart?.status, "running");
      }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
  );

  it.effect(
    "clears a pre-restart persisted quotaHold from SQLite when the job is granted with empty lastReportedHold",
    () =>
      Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:restart-clear");
        const runId = RunId.make("run:restart-clear");
        const attemptId = RunAttemptId.make("attempt:restart-clear");
        const instanceId = ProviderInstanceId.make("antigravity-free");
        const modelSelection = { instanceId, model: "gemini-4-neon" };
        const persistedHold: OrchestrationV2QuotaHold = {
          account: TrimmedNonEmptyString.make("Account Alpha"),
          resetAt: IsoDateTime.make("2026-12-29T04:16:00.000Z"),
        };

        yield* eventSink.write({
          events: [
            threadCreatedEvent(
              "restart-clear:thread",
              makeThread(threadId, now, {
                projectId: ProjectId.make("project:restart-clear"),
                title: "Child",
                modelSelection,
              }),
            ),
            runEvent(
              "restart-clear:run",
              "run.created",
              makeRun(threadId, runId, now, {
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                activeAttemptId: attemptId,
                status: "starting",
                quotaHold: persistedHold,
              }),
            ),
          ],
        });

        const { valid } = yield* launches.acquire(
          instanceId,
          parentThreadId,
          attemptId,
          withQuotaHoldSlot(
            { capacity: 2, release: Effect.void },
            { eventSink, projectionStore, idAllocator, threadId, runId, attemptId },
          ),
        );
        assert.isTrue(yield* valid);
        const afterGrant = yield* projectionStore.getRun(threadId, runId);
        assert.equal(afterGrant?.status, "starting");
        assert.isUndefined(afterGrant?.quotaHold);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            makePersistenceLayers().layerAll,
            DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
          ),
        ),
      ),
  );

  it.effect(
    "reactor delivers one single wake across deadline changes and restarts, and withdraws a queued wake when shortened or cleared",
    () => {
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("No provider process needed"),
      } as ProviderAdapter.ProviderAdapter["Service"];
      const database = SqlitePersistence.layerMemory;
      const harness = ProviderReplayHarness.layerWithRegistry(
        { name: "quota-hold-reactor" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: database, runEffectWorker: false },
      );
      const layer = layerReactor.pipe(Layer.provideMerge(harness));
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const nowMs = yield* Clock.currentTimeMillis;
        const parentId = ThreadId.make("thread:reactor-parent");
        const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("reactor:create-parent"),
          threadId: parentId,
          projectId: ProjectId.make("project:reactor"),
          title: "Parent",
          modelSelection,
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          ...modes,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("reactor:send-parent"),
          threadId: parentId,
          messageId: MessageId.make("message:reactor-parent"),
          text: "Delegate work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const parentRun = {
          ...(yield* projections.getThreadRecords(parentId, ["runs"])).runs[0]!,
          status: "running" as const,
          startedAt: now,
        };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("reactor:parent-running"),
              type: "run.updated",
              threadId: parentId,
              runId: parentRun.id,
              occurredAt: now,
              payload: parentRun,
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("reactor:delegate"),
          parentThreadId: parentId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Do work",
          completionWake: "always",
          modelSelection,
          createdBy: "agent",
          creationSource: "mcp",
          ...modes,
        });

        const task = (yield* projections.getThreadRecords(parentId, ["subagents"])).subagents[0]!;
        const childId = task.childThreadId!;
        const childRun = (yield* projections.getThreadRecords(childId, ["runs"])).runs[0]!;
        const startingChildRun = { ...childRun, status: "starting" as const };

        const parentWakeRuns = () =>
          projections
            .getThreadRecords(parentId, ["runs"])
            .pipe(
              Effect.map(({ runs }) =>
                runs.filter((run) => run.userMessageId.startsWith("message:delegated-quota-hold:")),
              ),
            );

        const waitForParentWakeStatus = (afterSeq: number, status: "queued" | "cancelled") =>
          orchestrator.streamReactorEvents("lifecycle", afterSeq).pipe(
            Stream.filter(
              (event) =>
                event.threadId === parentId &&
                (event.type === "run.created" || event.type === "run.updated") &&
                event.payload.userMessageId.startsWith("message:delegated-quota-hold:") &&
                event.payload.status === status,
            ),
            Stream.runHead,
          );

        // Let the forked reactor subscribe to streamReactorEvents before publishing child updates.
        yield* TestClock.adjust("1 millis");
        for (let i = 0; i < 10; i++) yield* Effect.yieldNow;

        // 1. Long hold (45m) -> reactor queues exactly 1 wake on the busy parent
        const seqBeforeHold = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("reactor:hold-1"),
              type: "run.updated",
              threadId: childId,
              runId: childRun.id,
              occurredAt: now,
              payload: {
                ...startingChildRun,
                quotaHold: {
                  account: TrimmedNonEmptyString.make("Account Alpha"),
                  resetAt: isoAt(nowMs + 45 * 60_000),
                },
              },
            },
          ],
        });
        yield* waitForParentWakeStatus(seqBeforeHold, "queued");
        const wakesAfterFirst = yield* parentWakeRuns();
        assert.equal(wakesAfterFirst.length, 1);
        assert.equal(wakesAfterFirst[0]?.status, "queued");

        // 2. Deadline shifts to 55m (or a restarted reactor replays) -> still 1 wake
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("reactor:hold-2"),
              type: "run.updated",
              threadId: childId,
              runId: childRun.id,
              occurredAt: now,
              payload: {
                ...startingChildRun,
                quotaHold: {
                  account: TrimmedNonEmptyString.make("Account Alpha"),
                  resetAt: isoAt(nowMs + 55 * 60_000),
                },
              },
            },
          ],
        });
        // Simulated restart: a fresh notifyParentOfQuotaHold call against the same DB
        yield* notifyParentOfQuotaHold({
          dispatch: orchestrator.dispatch,
          projections,
          parentThreadId: parentId,
          taskId: task.id,
          childThreadId: childId,
          runKey: childRun.id,
          hold: {
            account: TrimmedNonEmptyString.make("Account Alpha"),
            resetAt: isoAt(nowMs + 60 * 60_000),
          },
          now: nowMs,
        });
        assert.equal((yield* parentWakeRuns()).length, 1);

        // 3. Deadline shortens to 5m (<= 10m) -> queued wake is withdrawn
        const seqBeforeShorten = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("reactor:hold-short"),
              type: "run.updated",
              threadId: childId,
              runId: childRun.id,
              occurredAt: now,
              payload: {
                ...startingChildRun,
                quotaHold: {
                  account: TrimmedNonEmptyString.make("Account Alpha"),
                  resetAt: isoAt(nowMs + 5 * 60_000),
                },
              },
            },
          ],
        });
        yield* waitForParentWakeStatus(seqBeforeShorten, "cancelled");
        const wakesAfterShorten = yield* parentWakeRuns();
        assert.equal(wakesAfterShorten.length, 1);
        assert.equal(wakesAfterShorten[0]?.status, "cancelled");

        // 4. Remote task wake queued while parent is busy is withdrawn by clearRemoteQuotaHold
        const remoteRunKey = "remote-thread-1:remote-run-1";
        yield* syncRemoteQuotaHold({
          dispatch: orchestrator.dispatch,
          projections,
          parentThreadId: parentId,
          taskId: task.id,
          runKey: remoteRunKey,
          status: "starting",
          quotaHold: {
            account: TrimmedNonEmptyString.make("Remote Account"),
            resetAt: isoAt(nowMs + 45 * 60_000),
          },
        });
        const remoteWakeBefore = (yield* parentWakeRuns()).find((run) =>
          run.userMessageId.endsWith(remoteRunKey),
        );
        assert.equal(remoteWakeBefore?.status, "queued");
        yield* clearRemoteQuotaHold({
          dispatch: orchestrator.dispatch,
          projections,
          parentThreadId: parentId,
          taskId: task.id,
          runKeys: new Set([remoteRunKey]),
        });
        const remoteWakeAfter = (yield* parentWakeRuns()).find((run) =>
          run.userMessageId.endsWith(remoteRunKey),
        );
        assert.equal(remoteWakeAfter?.status, "cancelled");
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it("treats quota-hold wakes as urgent for leads while still batching ordinary subagent updates", () => {
    const now = DateTime.makeUnsafe("2026-12-29T03:24:00.000Z");
    const leadId = ThreadId.make("thread:lead-urgent");
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId, model: "gpt-5.1-codex" };
    const leadProjection = {
      thread: makeThread(leadId, now, { tags: [LEAD_THREAD_TAG], modelSelection }),
      runs: [],
      messages: [],
      subagents: [],
      providerThreads: [],
      providerSessions: [],
      providerTurns: [],
      turnItems: [],
      runtimeRequests: [],
    };

    const quotaHoldCommand = {
      type: "message.dispatch" as const,
      commandId: CommandId.make("cmd:lead-quota-hold"),
      threadId: leadId,
      messageId: MessageId.make(`message:delegated-quota-hold:${leadId}:run:child-1`),
      text: "Delegated task is waiting for account Alpha",
      notification: {
        source: { kind: "subagent" as const, childThreadId },
        outcome: "updated" as const,
        summary: TrimmedNonEmptyString.make("Delegated task waiting on Account Alpha"),
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" as const },
      createdBy: "agent" as const,
      creationSource: "server" as const,
    };

    const ordinarySubagentCommand = {
      ...quotaHoldCommand,
      commandId: CommandId.make("cmd:lead-subagent-update"),
      messageId: MessageId.make("message:ordinary-subagent-update:1"),
      text: "Subagent progress update",
      notification: {
        source: { kind: "subagent" as const, childThreadId },
        outcome: "updated" as const,
        summary: TrimmedNonEmptyString.make("Subagent updated"),
      },
    };

    // Quota-hold wake wakes an idle lead immediately (urgent -> route null, not deferred).
    assert.isTrue(isUrgent(quotaHoldCommand, []));
    assert.isNull(leadReportRoute(leadProjection, quotaHoldCommand, undefined, modelSelection));

    // Ordinary subagent "updated" notification is still batched (not urgent -> deferred).
    assert.isFalse(isUrgent(ordinarySubagentCommand, []));
    assert.equal(
      leadReportRoute(leadProjection, ordinarySubagentCommand, undefined, modelSelection),
      "defer",
    );
  });

  it.effect(
    "recovers an unread joined quota-hold wake in memory and SQL, while ignoring ordinary subagent updates",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };

        const leadHoldId = ThreadId.make("thread:lead-unread-hold");
        const leadHoldRunId = RunId.make("run:lead-unread-hold");
        const leadOrdinaryId = ThreadId.make("thread:lead-unread-ordinary");
        const leadOrdinaryRunId = RunId.make("run:lead-unread-ordinary");

        const holdMessageId = MessageId.make(
          `message:delegated-quota-hold:${leadHoldId}:run:child-1`,
        );
        const holdItem = {
          id: IdAllocator.derive.userTurnItem({ messageId: holdMessageId }),
          threadId: leadHoldId,
          runId: leadHoldRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          type: "notification" as const,
          status: "pending" as const,
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          source: { kind: "subagent" as const, childThreadId },
          outcome: "updated" as const,
          summary: TrimmedNonEmptyString.make("Delegated task waiting on Account Alpha"),
        };

        const ordinaryMessageId = MessageId.make("message:ordinary-subagent-update:2");
        const ordinaryItem = {
          ...holdItem,
          id: IdAllocator.derive.userTurnItem({ messageId: ordinaryMessageId }),
          threadId: leadOrdinaryId,
          runId: leadOrdinaryRunId,
          summary: TrimmedNonEmptyString.make("Subagent updated"),
        };

        yield* eventSink.write({
          events: [
            threadCreatedEvent(
              "unread:t1",
              makeThread(leadHoldId, now, { tags: [LEAD_THREAD_TAG], modelSelection }),
            ),
            runEvent(
              "unread:r1",
              "run.created",
              makeRun(leadHoldId, leadHoldRunId, now, {
                status: "interrupted",
                completedAt: now,
                modelSelection,
              }),
            ),
            turnItemUpdatedEvent("unread:i1", holdItem),
            threadCreatedEvent(
              "unread:t2",
              makeThread(leadOrdinaryId, now, { tags: [LEAD_THREAD_TAG], modelSelection }),
            ),
            runEvent(
              "unread:r2",
              "run.created",
              makeRun(leadOrdinaryId, leadOrdinaryRunId, now, {
                status: "interrupted",
                completedAt: now,
                modelSelection,
              }),
            ),
            turnItemUpdatedEvent("unread:i2", ordinaryItem),
          ],
        });

        // In-memory check and SQL recovery query must agree.
        assert.isTrue(isUnreadReport(holdItem));
        assert.isFalse(isUnreadReport(ordinaryItem));
        const recoveryIds = yield* projections.getRecoveryThreadIds("unread-steers");
        assert.include(recoveryIds, leadHoldId);
        assert.notInclude(recoveryIds, leadOrdinaryId);
      }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
  );

  it.effect(
    "does not bring back a joined quota-hold wake after restart once the wait has ended",
    () => {
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("No provider process needed"),
      } as ProviderAdapter.ProviderAdapter["Service"];
      const database = SqlitePersistence.layerMemory;
      const harness = ProviderReplayHarness.layerWithRegistry(
        { name: "quota-hold-stale-restart" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: database, runEffectWorker: false },
      );
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const nowMs = yield* Clock.currentTimeMillis;
        const leadId = ThreadId.make("thread:lead-stale-restart");
        const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("stale:create-lead"),
          threadId: leadId,
          projectId: ProjectId.make("project:stale"),
          title: "Lead",
          modelSelection,
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          ...modes,
        });
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("stale:tag-lead"),
          threadId: leadId,
          tag: LEAD_THREAD_TAG,
          tagged: true,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("stale:send-lead"),
          threadId: leadId,
          messageId: MessageId.make("message:stale-lead"),
          text: "Delegate work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const leadRun = {
          ...(yield* projections.getThreadRecords(leadId, ["runs"])).runs[0]!,
          status: "running" as const,
          startedAt: now,
        };
        yield* eventSink.write({
          events: [runEvent("stale:lead-running", "run.updated", leadRun, now)],
        });
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("stale:delegate"),
          parentThreadId: leadId,
          parentRunId: leadRun.id,
          parentNodeId: leadRun.rootNodeId!,
          task: "Do work",
          completionWake: "always",
          modelSelection,
          createdBy: "agent",
          creationSource: "mcp",
          ...modes,
        });
        const task = (yield* projections.getThreadRecords(leadId, ["subagents"])).subagents[0]!;
        const childId = task.childThreadId!;
        const childRun = (yield* projections.getThreadRecords(childId, ["runs"])).runs[0]!;
        const wakeMessageId = MessageId.make(
          `message:delegated-quota-hold:${leadId}:${childRun.id}`,
        );

        // While the child run is still starting with a long hold, a requeued wake goes through.
        yield* eventSink.write({
          events: [
            runEvent(
              "stale:child-held",
              "run.updated",
              {
                ...childRun,
                status: "starting",
                quotaHold: {
                  account: TrimmedNonEmptyString.make("Account Alpha"),
                  resetAt: isoAt(nowMs + 45 * 60_000),
                },
              },
              now,
            ),
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("stale:requeue-while-held"),
          threadId: leadId,
          messageId: wakeMessageId,
          text: "Delegated task is waiting for account Alpha",
          notification: {
            source: { kind: "subagent", childThreadId: childId },
            outcome: "updated",
            summary: TrimmedNonEmptyString.make("Delegated task waiting on Account Alpha"),
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const runsWhileHeld = (yield* projections.getThreadRecords(leadId, ["runs"])).runs.filter(
          (run) => run.userMessageId === wakeMessageId,
        );
        assert.equal(runsWhileHeld.length, 1);

        // Once the wait has ended (child started running), a restart requeue is dropped as stale.
        yield* eventSink.write({
          events: [
            runEvent(
              "stale:child-started",
              "run.updated",
              { ...childRun, status: "running", startedAt: now },
              now,
            ),
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("stale:requeue-after-ended"),
          threadId: leadId,
          messageId: wakeMessageId,
          text: "Delegated task is waiting for account Alpha",
          notification: {
            source: { kind: "subagent", childThreadId: childId },
            outcome: "updated",
            summary: TrimmedNonEmptyString.make("Delegated task waiting on Account Alpha"),
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const runsAfterEnded = (yield* projections.getThreadRecords(leadId, ["runs"])).runs.filter(
          (run) => run.userMessageId === wakeMessageId,
        );
        assert.equal(runsAfterEnded.length, 1);
      }).pipe(Effect.provide(harness));
    },
  );

  it.effect(
    "isStaleQuotaHoldWake keeps the wake on read failure or missing run, and checks remote task state",
    () =>
      Effect.gen(function* () {
        const localMessageId = MessageId.make(
          `message:delegated-quota-hold:${parentThreadId}:run:child-1`,
        );
        const localNotification = {
          source: { kind: "subagent" as const, childThreadId },
          outcome: "updated" as const,
          summary: TrimmedNonEmptyString.make("Delegated task waiting on Account Alpha"),
        };
        const readError = new ProjectionStore.ProjectionStoreReadError({
          threadId: childThreadId,
          cause: "db busy",
        });

        // Local child: read failure -> keep wake (false); missing run -> keep wake (false)
        assert.isFalse(
          yield* isStaleQuotaHoldWake(
            {
              getRun: () => Effect.fail(readError),
              getThreadRecords: () => Effect.die("unused"),
            },
            parentThreadId,
            localMessageId,
            localNotification,
          ),
        );
        assert.isFalse(
          yield* isStaleQuotaHoldWake(
            {
              getRun: () => Effect.undefined,
              getThreadRecords: () => Effect.die("unused"),
            },
            parentThreadId,
            localMessageId,
            localNotification,
          ),
        );

        // Remote child: open -> kept (false), terminal -> dropped (true), read failed -> kept (false)
        const remoteThreadId = ThreadId.make("thread:remote-child");
        const remoteRunId = RunId.make("run:remote-1");
        const remoteMessageId = MessageId.make(
          `message:delegated-quota-hold:${parentThreadId}:${remoteThreadId}:${remoteRunId}`,
        );
        const remoteNotification = {
          source: { kind: "subagent" as const },
          outcome: "updated" as const,
          summary: TrimmedNonEmptyString.make("Delegated task waiting on Remote Account"),
        };
        const remoteProjections = (status: "running" | "cancelled") =>
          ({
            getRun: () => Effect.die("unused"),
            getThreadRecords: () =>
              Effect.succeed({
                subagents: [
                  {
                    status,
                    remoteChild: {
                      environmentId: "env:remote",
                      threadId: remoteThreadId,
                      label: "Remote",
                      runId: remoteRunId,
                    },
                  },
                ],
              }),
          }) as unknown as Parameters<typeof isStaleQuotaHoldWake>[0];

        assert.isFalse(
          yield* isStaleQuotaHoldWake(
            remoteProjections("running"),
            parentThreadId,
            remoteMessageId,
            remoteNotification,
          ),
        );
        assert.isTrue(
          yield* isStaleQuotaHoldWake(
            remoteProjections("cancelled"),
            parentThreadId,
            remoteMessageId,
            remoteNotification,
          ),
        );
        assert.isFalse(
          yield* isStaleQuotaHoldWake(
            {
              getRun: () => Effect.die("unused"),
              getThreadRecords: () => Effect.fail(readError),
            },
            parentThreadId,
            remoteMessageId,
            remoteNotification,
          ),
        );
      }),
  );
});
