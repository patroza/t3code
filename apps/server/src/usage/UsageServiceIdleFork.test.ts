import { assert, it } from "@effect/vitest";
import { UsageDay, type UsageSummary, type UsageSummaryInput } from "@t3tools/contracts/usage";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as UsageService from "./UsageService.ts";
import * as UsageServiceIdleFork from "./UsageServiceIdleFork.ts";

const INPUT: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-08-01"),
  untilDay: UsageDay.make("2026-08-02"),
};

// Closing too early would drop records of deleted transcripts that no file holds yet.
it.effect("closes the usage service only when idle, after its scan and before the next one", () =>
  Effect.gen(function* () {
    const log: Array<string> = [];
    const scanned = yield* Deferred.make<void>();
    const saved = yield* Deferred.make<void>();
    const inner = Layer.effect(
      UsageService.UsageService,
      Effect.gen(function* () {
        log.push("open");
        yield* Effect.addFinalizer(() =>
          Effect.andThen(
            Effect.sync(() => log.push("saving")),
            Effect.andThen(
              Deferred.await(saved),
              Effect.sync(() => log.push("saved")),
            ),
          ),
        );
        return UsageService.UsageService.of({
          readSummary: () => Effect.as(Deferred.await(scanned), {} as UsageSummary),
          refreshRates: Effect.die("unused"),
          readRates: Effect.succeed(null),
        });
      }),
    );

    yield* Effect.gen(function* () {
      const usage = yield* UsageService.UsageService;
      assert.deepEqual(log, []);

      const caller = yield* Effect.forkChild(usage.readSummary(INPUT), { startImmediately: true });
      yield* Fiber.interrupt(caller);
      yield* TestClock.adjust("1 hour");
      assert.deepEqual(log, ["open"]);

      yield* Deferred.succeed(scanned, undefined);
      yield* TestClock.adjust("4 minutes");
      yield* usage.readSummary(INPUT);
      yield* TestClock.adjust("4 minutes");
      assert.deepEqual(log, ["open"]);

      yield* TestClock.adjust("1 minute");
      assert.deepEqual(log, ["open", "saving"]);
      const next = yield* Effect.forkChild(usage.readRates, { startImmediately: true });
      yield* TestClock.adjust("1 second");
      assert.deepEqual(log, ["open", "saving"]);
      yield* Deferred.succeed(saved, undefined);
      yield* Fiber.join(next);
      assert.deepEqual(log, ["open", "saving", "saved", "open"]);
    }).pipe(Effect.provide(UsageServiceIdleFork.releaseWhenIdle(inner)));
  }),
);
