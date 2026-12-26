/**
 * Fork: ClaudeAdapter.ts's hook for reading a transcript while it prepares a compaction. The parsed
 * entries of a long session take hundreds of MB, and the compaction of its copy runs for minutes.
 * After a restart many sessions prepare one at once, which filled the server's whole heap.
 */
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ClaudeTranscript } from "./claudePreparedCompaction.ts";

const oneAtATime = Semaphore.makeUnsafe(1);

/** What `facts` finds in the entries, without the entries. One transcript is in memory at a time. */
export const transcriptFacts = <Facts extends object, E, R>(
  read: Effect.Effect<(ClaudeTranscript & { readonly path: string }) | undefined, E, R>,
  facts: (entries: ClaudeTranscript["entries"]) => Facts,
) =>
  oneAtATime.withPermits(1)(
    Effect.map(read, (transcript) =>
      transcript === undefined
        ? undefined
        : {
            path: transcript.path,
            backgroundTasks: transcript.backgroundTasks,
            ...facts(transcript.entries),
          },
    ),
  );
