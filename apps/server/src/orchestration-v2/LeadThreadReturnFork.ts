/** Fork: brings a settled lead back to the user's list when it is the user's turn. */
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import { worksWhileSettled } from "./LeadThreadSettledFork.ts";
import { showsUser } from "./LeadThreadShellFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const LED_BY_PREFIX = ledByTag("");

// Cards that wait for the user, beside the ones that come as runtime requests.
const ASKING_ITEMS: ReadonlySet<string> = new Set([
  "secret_request",
  "link_request",
  "handoff_request",
  "feedback_request",
]);

/**
 * Whether an event makes it the user's turn. "family" also counts for the leads above the thread:
 * their list is the only place its question shows.
 */
export function returnsLead(event: OrchestrationV2DomainEvent): "own" | "family" | null {
  switch (event.type) {
    case "turn-item.updated": {
      const item = event.payload;
      if (item.type === "dynamic_tool") {
        return item.status === "completed" && showsUser(item) ? "own" : null;
      }
      return ASKING_ITEMS.has(item.type) && item.status === "waiting" ? "family" : null;
    }
    case "runtime-request.updated":
      return event.payload.status === "pending" &&
        event.payload.kind !== "auth_refresh" &&
        event.payload.kind !== "dynamic_tool_call"
        ? "family"
        : null;
    case "provider-thread.updated":
      return backgroundWorkNeedsUserAction(event.payload.pendingBackgroundTasks ?? [])
        ? "family"
        : null;
    case "run.updated":
      return event.payload.status === "failed" ? "own" : null;
    default:
      return null;
  }
}

/** The same rule on a stored row, for what happened just before the server stopped. */
export const missedReturn = (shell: OrchestrationV2ThreadShell): boolean => {
  const { settledAt } = shell;
  if (shell.settledOverride !== "settled" || settledAt === null) return false;
  const after = (at: DateTime.Utc | null | undefined) =>
    at != null && DateTime.isGreaterThan(at, settledAt);
  return (
    after(shell.leadSpokeAt) ||
    after(shell.pendingRuntimeRequest?.createdAt) ||
    (shell.status === "failed" && after(shell.latestRunCompletedAt))
  );
};

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const bringBack = (threadId: ThreadId, cause: string) =>
    engine.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make(`server:lead-return:${threadId}:${cause}`),
      threadId,
      reason: "user",
    });

  const handle = Effect.fn("LeadThreadReturn.handle")(
    function* (event: OrchestrationV2DomainEvent) {
      const scope = returnsLead(event);
      if (scope === null) return;
      const seen = new Set<ThreadId>();
      let next: ThreadId | null = event.threadId;
      while (next !== null && !seen.has(next)) {
        seen.add(next);
        const thread: OrchestrationV2AppThread = yield* projections.getThread(next);
        if (
          worksWhileSettled(thread) &&
          thread.settledOverride === "settled" &&
          thread.settledAt !== null &&
          thread.archivedAt === null &&
          // Otherwise the user settled it knowing this.
          DateTime.isGreaterThan(event.occurredAt, thread.settledAt)
        ) {
          yield* bringBack(thread.id, event.id);
        }
        if (scope === "own") return;
        const tag = ledByTagOf(thread);
        next =
          thread.lineage.relationshipToParent === "subagent"
            ? thread.lineage.parentThreadId
            : tag === null
              ? null
              : ThreadId.make(tag.slice(LED_BY_PREFIX.length));
      }
    },
    (effect, event) =>
      effect.pipe(
        // A thread put under a lead on another machine names a lead this server does not have.
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.void }),
        Effect.catchCause((cause) =>
          Effect.logWarning("bringing back a settled lead thread failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const catchUp = Effect.gen(function* () {
    const { threads } = yield* projections.getShellSnapshot({ location: "active" });
    for (const thread of threads) {
      if (worksWhileSettled(thread) && missedReturn(thread)) {
        yield* bringBack(thread.id, `missed:${DateTime.formatIso(thread.settledAt!)}`);
      }
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("looking for settled lead threads to bring back failed", { cause }),
    ),
  );

  const start = Effect.fn("LeadThreadReturn.start")(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("lead thread event stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(catchUp);
  });

  return { start, handle, catchUp };
});

export const layer = Layer.effectDiscard(Effect.flatMap(make, (service) => service.start())).pipe(
  Layer.provide(ProjectionStore.layer),
);
