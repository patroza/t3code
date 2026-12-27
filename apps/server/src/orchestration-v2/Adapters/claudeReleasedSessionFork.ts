/**
 * Fork: what a Claude session leaves behind for a compaction that is applied after its process was
 * closed. ClaudeAdapter.ts otherwise refuses without a live process, because after a crash or a Stop
 * only the resumed session learns which work ended.
 */
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { claudeTranscriptReader, isUnusedClaudeCompaction } from "./claudePreparedCompaction.ts";

interface ReleasedSession {
  /** Claude's own compaction point, which only a live process reports. */
  readonly threshold: number | undefined;
  /** The last entry of the settled turn. Its transcript must still hold it. */
  readonly settledCursor: string | null | undefined;
}

/** Native sessions whose process ended with nothing left to do. A new process removes its entry. */
export const makeReleasedSessions = () => {
  const released = new Map<string, ReleasedSession>();
  /** Closed sessions whose process is still ending, until a new process takes over. */
  const ending = new Map<string, ReleasedSession>();
  return {
    get: (nativeThreadId: string) => released.get(nativeThreadId),
    has: (nativeThreadId: string) => released.has(nativeThreadId),
    delete: (nativeThreadId: string) => {
      ending.delete(nativeThreadId);
      released.delete(nativeThreadId);
    },
    /** Closes the session and remembers it when it was at rest and its process is gone. */
    close: Effect.fn("claudeReleasedSessionFork.close")(function* (input: {
      readonly live: {
        readonly nativeThreadId: string;
        readonly query: { readonly exited?: Effect.Effect<void> };
      } | null;
      readonly atRest: Effect.Effect<ReleasedSession | undefined>;
      readonly close: Effect.Effect<void>;
    }) {
      const { live } = input;
      const session = live === null ? undefined : yield* input.atRest;
      yield* input.close;
      if (live === null || session === undefined) return;
      // Claude can still be writing the turn's last entries; only an exited process is done. The
      // close does not wait for it: until then the next turn resumes the session as it is.
      ending.set(live.nativeThreadId, session);
      yield* (live.query.exited ?? Effect.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (ending.get(live.nativeThreadId) !== session) return;
            ending.delete(live.nativeThreadId);
            released.set(live.nativeThreadId, session);
          }),
        ),
        Effect.timeoutOption("30 seconds"),
        Effect.forkDetach({ startImmediately: true }),
      );
    }),
  };
};

/** Discards a copy without the session that made it. */
export const keptCompactionOwner = (
  fileSystem: FileSystem.FileSystem,
  copyPath: string,
): Pick<
  ProviderAdapter.ProviderAdapterSessionRuntime,
  "applyPreparedCompaction" | "discardPreparedCompaction"
> => ({
  // The next session applies it. This says that Claude does not take the copy by itself.
  applyPreparedCompaction: () => Effect.succeed(null),
  discardPreparedCompaction: Effect.fn("claudeReleasedSessionFork.discard")(
    function* (prepared) {
      if (!(yield* fileSystem.exists(copyPath))) return;
      const reader = claudeTranscriptReader();
      yield* fileSystem
        .stream(copyPath)
        .pipe(Stream.runForEach((chunk) => Effect.sync(() => reader.push(chunk))));
      // Somebody else may have continued the copy.
      if (!isUnusedClaudeCompaction(reader.end().entries, prepared.cutPoint)) return;
      yield* fileSystem.remove(copyPath);
      yield* fileSystem.remove(copyPath.replace(/\.jsonl$/, ""), { recursive: true, force: true });
    },
    (effect, prepared) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.claude-prepared-compaction-discard-failed", {
            nativeThreadId: prepared.nativeThreadId,
            cause,
          }),
        ),
      ),
  ),
});
