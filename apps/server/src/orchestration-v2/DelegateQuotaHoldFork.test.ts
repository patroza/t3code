import {
  IsoDateTime,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2QuotaHold } from "@t3tools/contracts/quotaHoldFork";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import {
  LONG_HOLD_NOTIFY_MS,
  MIN_VISIBLE_HOLD_MS,
  VERY_LONG_HOLD_MS,
  computePendingQuotaHold,
  formatHoldDuration,
  notifyParentOfQuotaHold,
  quotaHoldField,
  quotaHoldWakeMessage,
  syncRemoteQuotaHold,
} from "./DelegateQuotaHoldFork.ts";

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
        const refillMs = now + 52 * 60_000;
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
        yield* TestClock.adjust("50 minutes");
        assert.isFalse(started);
        assert.equal(observedHolds.length, 1);

        // Starts automatically at refill and clears the hold
        yield* TestClock.adjust("2 minutes");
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
      assert.deepEqual(shortHolds, []);

      // Longer hold interrupted (cancelled): clears hold via acquireRelease finalizer
      const now2 = yield* Clock.currentTimeMillis;
      const longReset = isoAt(now2 + 30 * 60_000);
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
      const firstReset = isoAt(now + 5 * 60_000);
      const extendedReset = isoAt(now + 45 * 60_000);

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

      // Deadline extends to 45 minutes -> updated hold emitted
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

  it("computes unknown-reset holds and enforces wake thresholds", () => {
    const now = Date.parse("2026-12-29T03:24:00.000Z");

    // Unknown reset time during probe without candidateUntil
    const unknown = computePendingQuotaHold({
      account: {
        quota: { reset: 0, probeUntil: now + 20_000 },
        modelResets: new Map(),
      },
      model: undefined,
      now,
      accountLabel: "Account Alpha",
    });
    assert.deepEqual(unknown, {
      account: TrimmedNonEmptyString.make("Account Alpha"),
      resetAt: null,
    });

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
    assert.include(mediumWake!.text, "Account Alpha");
    assert.include(mediumWake!.text, "52m");
    assert.include(mediumWake!.text, "task_cancel");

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
});
