// Fork-only local trace sampling policy (SHOP-1605): sample fast (<50 ms), eventless,
// successful spans in server.trace.ndjson (1-in-256) when routine sampling is active.
// Sampling 10-50 ms SQLite/routine spans is intentional; >=50 ms spans, errors, events, and OTLP stay full.

import * as ServerConfig from "../config.ts";

export const FORK_FAST_SPAN_SAMPLE_THRESHOLD_NANOS = 50_000_000n;

export const forkFastSpanSampleThresholdNanos = (
  config: ServerConfig.ServerConfig["Service"],
): bigint | undefined =>
  ServerConfig.sampleRoutineSpans(config) ? FORK_FAST_SPAN_SAMPLE_THRESHOLD_NANOS : undefined;
