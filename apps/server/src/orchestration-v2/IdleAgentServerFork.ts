/**
 * Fork: a dev server keeps an agent's session open only while its thread is open. One that a
 * settled or archived thread left behind held the process without any limit.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { worksWhileSettled } from "./LeadThreadSettledFork.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

/** ProviderSessionManager.ts's hook: the threads whose servers count. */
export const withOpenThreads = Effect.fn("IdleAgentServerFork.withOpenThreads")(function* (
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThread">,
  threadIds: ReadonlySet<ThreadId>,
) {
  const open = yield* Effect.filter(threadIds, (threadId) =>
    projections.getThread(threadId).pipe(
      Effect.map(
        (thread) =>
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          ((thread.settledAt === null && thread.settledOverride !== "settled") ||
            worksWhileSettled(thread)),
      ),
      // Unknown must not end a server that somebody uses.
      Effect.orElseSucceed(() => true),
    ),
  );
  return new Set(open);
});
