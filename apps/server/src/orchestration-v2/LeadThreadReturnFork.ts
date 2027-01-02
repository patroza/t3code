/** Fork: brings a settled lead back to the user's list when it is the user's turn. */
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { isLeadThread, LEAD_THREAD_TAG, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import { followCatchUp } from "./LeadThreadCatchUpFork.ts";
import { repairLeadLinks } from "./LeadLinkRepairFork.ts";
import { worksWhileSettled } from "./LeadThreadSettledFork.ts";
import { showsUser } from "./LeadThreadShellFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { dropStaleSnoozes, makeSnoozeClock } from "./QuestionSnoozeFork.ts";
import { dropRepeatedQuestion } from "./RepeatedQuestionFork.ts";
import { getThreadWithoutLinks, type ThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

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
function returnsLead(event: OrchestrationV2DomainEvent): "own" | "family" | null {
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

/** Whether a thread may have started to wait for the user. Its list row has the last word. */
export const mayAskUser = (event: OrchestrationV2DomainEvent): boolean =>
  returnsLead(event) === "family";

/** Whether what a thread asked may be over, or no longer a lead's. Its list row has the last word. */
export const mayEndAsk = (event: OrchestrationV2DomainEvent): boolean => {
  switch (event.type) {
    case "turn-item.updated":
      return ASKING_ITEMS.has(event.payload.type) && event.payload.status !== "waiting";
    case "runtime-request.updated":
    case "provider-thread.updated":
    case "run.updated":
    case "run.background-work-cancelled":
    case "thread.settled":
    case "thread.archived":
    case "thread.deleted":
    case "thread.tags-updated":
      return true;
    default:
      return false;
  }
};

/** The same rule on a stored row, for what happened just before the server stopped. */
const missedReturn = (shell: OrchestrationV2ThreadShell): boolean => {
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

// No lead is older than the feature, so older events cannot hold the tag.
const FIRST_LEAD_AT = "2026-12-24";
const EVENTS_PER_READ = 1_000;

interface TagEvent {
  readonly sequence: number;
  readonly occurred_at: string;
  readonly tagged: number | null;
}

/**
 * When a lead was tagged, from its events: one tagged by an earlier version did not keep it. Read
 * newest first in small steps, because a busy lead has too many events for one read. Null when no
 * event tagged it, so it was created as a lead.
 */
export const readLeadSince = Effect.fn("LeadThread.readSince")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  let before = Number.MAX_SAFE_INTEGER;
  let since: string | null = null;
  for (;;) {
    const events: ReadonlyArray<TagEvent> = yield* sql<TagEvent>`
      SELECT sequence, occurred_at,
        CASE WHEN event_type = 'thread.tags-updated'
          THEN instr(payload_json, ${`"${LEAD_THREAD_TAG}"`}) > 0 END AS tagged
      FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id = ${threadId} AND sequence < ${before}
      ORDER BY sequence DESC LIMIT ${EVENTS_PER_READ}
    `.pipe(NodeSqliteClient.readOnly);
    for (const event of events) {
      if (event.occurred_at < FIRST_LEAD_AT || event.tagged === 0) return since;
      if (event.tagged === 1) since = event.occurred_at;
      before = event.sequence;
    }
    if (events.length < EVENTS_PER_READ) return since;
    yield* Effect.sleep("20 millis");
  }
});

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const recordLeadSince = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell) {
    const since = yield* readLeadSince(thread.id);
    yield* engine.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`server:lead-since:${thread.id}`),
      threadId: thread.id,
      tag: LEAD_THREAD_TAG,
      tagged: true,
      leadSince: since === null ? thread.createdAt : DateTime.makeUnsafe(since),
    });
  });

  const bringBack = (threadId: ThreadId, cause: string) =>
    engine.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make(`server:lead-return:${threadId}:${cause}`),
      threadId,
      reason: "user",
    });

  const bringBackSettled = Effect.fnUntraced(function* (
    threadId: ThreadId,
    scope: "own" | "family",
    at: DateTime.Utc,
    cause: string,
  ) {
    const seen = new Set<ThreadId>();
    let next: ThreadId | null = threadId;
    while (next !== null && !seen.has(next)) {
      seen.add(next);
      const thread: ThreadWithoutLinks = yield* getThreadWithoutLinks(projections, next);
      if (
        worksWhileSettled(thread) &&
        thread.settledOverride === "settled" &&
        thread.settledAt !== null &&
        thread.archivedAt === null &&
        // Otherwise the user settled it knowing this.
        DateTime.isGreaterThan(at, thread.settledAt)
      ) {
        yield* bringBack(thread.id, cause);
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
  });

  const guarded = <E extends { readonly _tag: string }, R>(
    threadId: ThreadId,
    effect: Effect.Effect<void, E, R>,
  ) =>
    effect.pipe(
      Effect.catchCause((cause) => {
        // A thread put under a lead on another machine names a lead this server does not have.
        const error = Option.getOrNull(Cause.findErrorOption(cause));
        return error?._tag === "ProjectionStoreThreadNotFoundError"
          ? Effect.void
          : Effect.logWarning("bringing back a settled lead thread failed", { threadId, cause });
      }),
    );

  const handle = Effect.fn("LeadThreadReturn.handle")(
    function* (event: OrchestrationV2DomainEvent) {
      yield* dropRepeatedQuestion(engine, projections, event);
      yield* dropStaleSnoozes(engine, projections, event);
      yield* followCatchUp(engine, projections, event);
      const scope = returnsLead(event);
      if (scope !== null) {
        // A failed turn is stored again when a later report is delivered. That is no new failure.
        const at =
          event.type === "run.updated"
            ? (event.payload.completedAt ?? event.occurredAt)
            : event.occurredAt;
        yield* bringBackSettled(event.threadId, scope, at, event.id);
      }
    },
    (effect, event) => guarded(event.threadId, effect),
  );

  /** A question that is due again counts as asked at that moment. */
  const snoozes = makeSnoozeClock(projections, (threadId, untilMs) =>
    guarded(
      threadId,
      bringBackSettled(
        threadId,
        "family",
        DateTime.makeUnsafe(untilMs),
        `snoozed:${threadId}:${untilMs}`,
      ),
    ),
  );

  const catchUp = Effect.gen(function* () {
    const { threads } = yield* projections.getShellSnapshot({ location: "active" });
    for (const thread of threads) {
      if (isLeadThread(thread) && thread.leadSince == null) yield* recordLeadSince(thread);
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
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
        Effect.andThen(snoozes.note(event), handle(event)),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("lead thread event stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(catchUp);
    yield* forkParked(
      ServerEnvironment.ServerEnvironment.pipe(
        Effect.flatMap((environment) => environment.getEnvironmentId),
        Effect.flatMap(repairLeadLinks),
        Effect.catchCause((cause) =>
          Effect.logWarning("looking for threads that lost their lead failed", { cause }),
        ),
      ),
    );
    yield* forkParked(snoozes.run);
  });

  return { start, handle, catchUp };
});

export const layer = Layer.effectDiscard(Effect.flatMap(make, (service) => service.start())).pipe(
  Layer.provide(ProjectionStore.layer),
);
