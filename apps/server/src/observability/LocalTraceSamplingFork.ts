// Fork-only local trace sampling policy (SHOP-1605): sample fast (<50 ms), eventless,
// successful spans in server.trace.ndjson (1-in-256) when routine sampling is active.
// Errors, interruptions, spans with events, slow spans (>=50 ms), and OTLP export stay untouched.

import * as ServerConfig from "../config.ts";

export const FORK_FAST_SPAN_SAMPLE_THRESHOLD_NANOS = 50_000_000n;

export const forkFastSpanSampleThresholdNanos = (
  config: ServerConfig.ServerConfig["Service"],
): bigint | undefined =>
  ServerConfig.sampleRoutineSpans(config) ? FORK_FAST_SPAN_SAMPLE_THRESHOLD_NANOS : undefined;
