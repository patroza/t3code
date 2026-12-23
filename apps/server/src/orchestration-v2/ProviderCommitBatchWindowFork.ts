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
  readonly jobs: ReadonlyArray<{
    readonly queuedAt: number;
    readonly bytes: number;
    readonly deferrable: boolean;
  }>;
}

/** Only actively streaming/running snapshots may wait in the collection window; finished answers and settled items flush immediately. */
export function isDeferrableSnapshot(event: { readonly type: string }): boolean {
  if (event.type === "message.updated" && "message" in event) {
    const message = event.message as { readonly streaming?: boolean };
    return message.streaming === true;
  }
  if (event.type === "turn_item.updated" && "turnItem" in event) {
    const turnItem = event.turnItem as { readonly status?: string; readonly streaming?: boolean };
    return turnItem.status === "running" || turnItem.streaming === true;
  }
  if (event.type === "node.updated" && "node" in event) {
    const node = event.node as { readonly status?: string };
    return node.status === "running";
  }
  return false;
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
  let anyImmediate = false;

  for (const stream of input.streams) {
    if (stream.jobs.length === 0) continue;
    if (stream.finishing) anyImmediate = true;
    queuedCount += stream.jobs.length;
    for (const job of stream.jobs) {
      queuedBytes += job.bytes;
      if (!job.deferrable) anyImmediate = true;
    }
  }

  if (queuedCount === 0) return -1;
  if (
    input.collectWindowMs <= 0 ||
    input.hasWaitingWrites ||
    anyImmediate ||
    queuedCount >= input.maxEvents ||
    queuedBytes >= input.maxBytes
  ) {
    return 0;
  }
  return Math.max(0, input.lastCommittedAt + input.collectWindowMs - input.now);
}
