/**
 * Fork: one log line every five minutes that tells a leak from garbage and from native memory.
 * RSS alone cannot: the heap swings by hundreds of MB between two collections.
 */
import * as NodeV8 from "node:v8";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

const SAMPLE_INTERVAL = Duration.seconds(1);
const SAMPLES_PER_LINE = 300;

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

/** Resident plus swapped private memory, or null where there is no `/proc`. */
const readPrivateBytes = Effect.gen(function* () {
  const status = yield* (yield* FileSystem.FileSystem).readFileString("/proc/self/status");
  const kib = (field: string) =>
    Number(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m").exec(status)?.[1] ?? Number.NaN);
  const bytes = (kib("RssAnon") + kib("VmSwap")) * 1024;
  return Number.isNaN(bytes) ? null : bytes;
}).pipe(Effect.orElseSucceed(() => null));

// Untraced: it runs every second for the life of the server.
const logWindow = Effect.fnUntraced(function* () {
  let lowest = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < SAMPLES_PER_LINE; sample++) {
    yield* Effect.sleep(SAMPLE_INTERVAL);
    lowest = Math.min(lowest, NodeV8.getHeapStatistics().used_heap_size);
  }
  const heap = NodeV8.getHeapStatistics();
  const { rss, external, arrayBuffers } = process.memoryUsage();
  const privateBytes = yield* readPrivateBytes;
  const resources = process.getActiveResourcesInfo();
  const count = (type: string) => resources.filter((resource) => resource === type).length;
  yield* Effect.logInfo(
    [
      "server memory:",
      `uptimeMin=${Math.round(process.uptime() / 60)}`,
      // The heap right after a collection, which is what the server still uses.
      `liveHeapMb=${mb(lowest)}`,
      `heapMb=${mb(heap.total_physical_size)}`,
      // SQLite, buffers, worker threads and what malloc keeps.
      ...(privateBytes === null ? [] : [`nativeMb=${mb(privateBytes - heap.total_physical_size)}`]),
      `externalMb=${mb(external)}`,
      `arrayBuffersMb=${mb(arrayBuffers)}`,
      `rssMb=${mb(rss)}`,
      `sockets=${count("TCPSocketWrap")}`,
      `pipes=${count("PipeWrap")}`,
      `processes=${count("ProcessWrap")}`,
    ].join(" "),
  );
});

export const layer = Layer.effectDiscard(Effect.forkScoped(Effect.forever(logWindow())));
