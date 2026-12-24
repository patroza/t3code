import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  makeLocalFileTracer,
  type TraceRecord,
  type TraceSink,
} from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { FORK_FAST_SPAN_SAMPLE_THRESHOLD_NANOS } from "./LocalTraceSamplingFork.ts";

function makeMemorySink() {
  const records: Array<TraceRecord> = [];
  const sink: TraceSink = {
    filePath: ":memory:",
    push: (record) => {
      records.push(record);
    },
    flush: Effect.void,
    flushSync: () => {},
    close: () => Effect.void,
  };
  return { records, sink };
}

it.effect(
  "drops fast eventless successful spans while keeping slow, failed, and evented spans",
  () =>
    Effect.gen(function* () {
      const { records, sink } = makeMemorySink();
      const tracer = yield* makeLocalFileTracer({
        filePath: ":memory:",
        maxBytes: 1024 * 1024,
        maxFiles: 1,
        batchWindowMs: 100,
        sink,
        sampleRoutineSpans: true,
        fastSpanSampleThresholdNanos: FORK_FAST_SPAN_SAMPLE_THRESHOLD_NANOS,
      });

      yield* Effect.gen(function* () {
        // 40 fast (<50 ms) successful spans without routine attribute: almost all dropped (only 1/256 sampled).
        for (let i = 0; i < 40; i++) {
          yield* Effect.void.pipe(Effect.withSpan(`fast.span.${i}`));
        }
        // Slow (>=50 ms) successful span: always kept.
        yield* TestClock.adjust("60 millis").pipe(Effect.withSpan("slow.span"));
        // Fast failed span: always kept.
        yield* Effect.fail("boom").pipe(Effect.withSpan("failed.span"), Effect.ignore);
        // Fast span with event: always kept.
        yield* Effect.annotateCurrentSpan("k", "v").pipe(
          Effect.andThen(Effect.log("event")),
          Effect.withSpan("evented.span"),
        );
      }).pipe(Effect.provideService(Tracer.Tracer, tracer));

      const names = new Set(records.map((r) => r.name));
      assert.isTrue(names.has("slow.span"));
      assert.isTrue(names.has("failed.span"));
      assert.isTrue(names.has("evented.span"));
      const fastKept = records.filter((r) => r.name.startsWith("fast.span.")).length;
      assert.isBelow(fastKept, 5);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
