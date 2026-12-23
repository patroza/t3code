// Fork-only 150 ms collection window for ProviderCommitBatch (SHOP-1605).
// Flushes immediately (0 ms) on non-snapshot controls (stream.finishing),
// waiting writers/barriers, or full batches (MAX_EVENTS / MAX_BYTES).

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export const FORK_DEFAULT_COLLECT_WINDOW_MS = 150;

export const collectWindowMs = Config.Int("T3CODE_PROVIDER_COMMIT_BATCH_WINDOW_MS").pipe(
  Config.withDefault(FORK_DEFAULT_COLLECT_WINDOW_MS),
  Config.map((ms) => Math.max(0, ms)),
  Effect.orDie,
);

export interface CollectWindowStreamView {
  readonly finishing: boolean;
  readonly jobs: ReadonlyArray<{ readonly queuedAt: number; readonly bytes: number }>;
}

/**
 * Returns:
 * - `-1` when no snapshot is queued across any stream (worker should wait for a wake signal)
 * - `0` when the worker should flush immediately
 * - `> 0` milliseconds to sleep while waiting for more snapshots or an urgent wake signal
 */
export function computeCollectDelayMs(input: {
  readonly collectWindowMs: number;
  readonly now: number;
  readonly lastCommittedAt: number;
  readonly hasWaitingWrites: boolean;
  readonly maxEvents: number;
  readonly maxBytes: number;
  readonly streams: Iterable<CollectWindowStreamView>;
}): number {
  let queuedCount = 0;
  let queuedBytes = 0;
  let anyFinishing = false;

  for (const stream of input.streams) {
    if (stream.jobs.length === 0) continue;
    if (stream.finishing) anyFinishing = true;
    queuedCount += stream.jobs.length;
    for (const job of stream.jobs) queuedBytes += job.bytes;
  }

  if (queuedCount === 0) return -1;
  if (
    input.collectWindowMs <= 0 ||
    input.hasWaitingWrites ||
    anyFinishing ||
    queuedCount >= input.maxEvents ||
    queuedBytes >= input.maxBytes
  ) {
    return 0;
  }
  return Math.max(0, input.lastCommittedAt + input.collectWindowMs - input.now);
}
