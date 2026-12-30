/** Fork: "Catch me up" on a lead. Which period it covers, and when that is used up. */
import {
  CommandId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  awaySinceOf,
  awayTag,
  breakOf,
  breakTag,
  caughtUpAtOf,
  caughtUpTag,
  catchUpRetryTag,
  isAwayTag,
  isBreakTag,
  isCatchUpMessage,
  isCatchUpRetryTag,
  isCaughtUpTag,
  isLeadThread,
  type LeadBreak,
} from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { SNOOZE_TELL_MESSAGE_PREFIX } from "@t3tools/shared/questionSnooze";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { showsUser } from "./LeadThreadShellFork.ts";
import { leadThreadsEnabled } from "./LeadThreadTurnFork.ts";
import type { OrchestratorV2 } from "./Orchestrator.ts";
import type { ProjectionStoreV2, ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { getRecordsWithoutLinks, getThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

const LEAD_AWAY_MS = 3 * 60 * 60_000;
// Longer than a client holds back the visits of someone who is watching (VISIT_DISPATCH_THROTTLE_MS).
const WATCHED_MS = 2 * 60_000;
/** Far more than anyone writes in one sitting. */
const MAX_WRITTEN = 200;

/**
 * The last break once the user was at the lead at these times, oldest first and all after `lastMs`.
 * Someone who only looked in for less than a break did not catch up, so the next absence keeps the
 * start of the one before it.
 */
function breakAfter(
  known: LeadBreak | null,
  lastMs: number,
  presentMs: ReadonlyArray<number>,
): LeadBreak | null {
  let last = lastMs;
  let latest = known;
  for (const at of presentMs) {
    if (at - last >= LEAD_AWAY_MS) {
      const lookedIn = latest !== null && last - latest.backMs < LEAD_AWAY_MS;
      latest = { startMs: lookedIn ? latest!.startMs : last, leftMs: last, backMs: at };
    }
    last = Math.max(last, at);
  }
  return latest;
}

/** When the user wrote in the lead or answered its cards, wherever they did it. */
type WrittenAfter = (threadId: ThreadId, afterMs: number) => Effect.Effect<ReadonlyArray<number>>;

/**
 * The lead's tags once this visit shows a break, or null to leave them alone. Runs before the visit
 * overwrites when the user was last here. A card answered from the needs-you list or a notification
 * comes before the visit, so what they wrote counts as well.
 */
export const leadAwayTags = Effect.fn("LeadCatchUp.leadAwayTags")(
  function* (
    store: Pick<ProjectionStoreV2Shape, "listActiveThreads">,
    writtenAfter: WrittenAfter,
    thread: OrchestrationV2AppThread,
    opened: boolean,
    now: DateTime.Utc,
  ) {
    const nowMs = DateTime.toEpochMillis(now);
    const visitedMs = Math.max(
      thread.lastVisitedAt === null ? 0 : DateTime.toEpochMillis(thread.lastVisitedAt),
      thread.opens?.openedAt ?? 0,
    );
    if (!isLeadThread(thread) || visitedMs === 0 || nowMs - visitedMs < LEAD_AWAY_MS) return null;
    if (!(yield* leadThreadsEnabled)) return null;

    const caughtUpMs = caughtUpAtOf(thread) ?? 0;
    const stored = breakOf(thread);
    // A summary used up the breaks before it.
    const known = stored !== null && stored.backMs > caughtUpMs ? stored : null;
    const written = yield* writtenAfter(thread.id, visitedMs);
    const lastMs = written.at(-1) ?? visitedMs;
    const news = (sinceMs: number, untilMs: number) =>
      Effect.map(store.listActiveThreads(), (entries) =>
        entries.some((entry) => {
          const updatedMs = DateTime.toEpochMillis(entry.updatedAt);
          return (
            updatedMs > sinceMs &&
            updatedMs <= untilMs &&
            (entry.id === thread.id ||
              entry.lineage.parentThreadId === thread.id ||
              entry.delegatedFrom?.threadId === thread.id)
          );
        }),
      );
    // Someone who kept the lead open sees news as it lands, so only older news was missed.
    const cameBack =
      opened || nowMs - lastMs < LEAD_AWAY_MS || (yield* news(lastMs, nowMs - WATCHED_MS));
    const next = breakAfter(known, visitedMs, cameBack ? [...written, nowMs] : written);
    if (next === null || next.backMs === stored?.backMs) return null;

    const others = (thread.tags ?? []).filter((tag) => !isAwayTag(tag) && !isBreakTag(tag));
    const offers = awaySinceOf(thread) !== null && known !== null;
    return [
      ...others,
      breakTag(next),
      ...(offers || (yield* news(next.leftMs, nowMs)) ? [awayTag(next.leftMs)] : []),
    ];
  },
  // The offer is a courtesy: failing to work it out must not fail the visit.
  Effect.catch((cause) =>
    Effect.logWarning("Could not record an absence from a lead thread", { cause }).pipe(
      Effect.as(null),
    ),
  ),
);

/** `leadAwayTags` for Orchestrator.ts, whose layer does not name the database it runs on. */
export const makeLeadAwayTags = Effect.fn("LeadCatchUp.makeLeadAwayTags")(function* (
  store: Pick<ProjectionStoreV2Shape, "listActiveThreads">,
) {
  const found = yield* Effect.serviceOption(SqlClient.SqlClient);
  const writtenAfter: WrittenAfter = (threadId, afterMs) => {
    if (Option.isNone(found)) return Effect.succeed([]);
    const sql = found.value;
    // Spelled as orchestration_v2_projection_messages_latest_authored_idx.
    return sql<{ readonly at: string }>`
      SELECT created_at AS at FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND role = 'user'
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
        AND message_id NOT LIKE ${`${SNOOZE_TELL_MESSAGE_PREFIX}%`}
        AND updated_at > ${DateTime.formatIso(DateTime.makeUnsafe(afterMs))}
      ORDER BY updated_at DESC, message_id DESC LIMIT ${MAX_WRITTEN}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) =>
        rows
          .map(({ at }) => DateTime.toEpochMillis(DateTime.makeUnsafe(at)))
          .filter((at) => at > afterMs)
          .toSorted((a, b) => a - b),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read when the user wrote to a lead", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    );
  };
  return (thread: OrchestrationV2AppThread, opened: boolean, now: DateTime.Utc) =>
    leadAwayTags(store, writtenAfter, thread, opened, now);
});

const continues = (run: OrchestrationV2Run): RunId | undefined =>
  run.restartContinuationOfRunId ??
  run.manualContinuationOfRunId ??
  run.usageLimitContinuationOfRunId;

type Store = Pick<ProjectionStoreV2["Service"], "getThreadRecords">;

/** The message and runs of the summary this run writes, also when a restart cut it in two. */
const catchUpOf = Effect.fn("LeadCatchUp.catchUpOf")(function* (
  projections: Store,
  last: OrchestrationV2Run,
) {
  const runs = [last];
  for (let run = last; runs.length < 10;) {
    if (isCatchUpMessage(run.userMessageId)) return { messageId: run.userMessageId, runs };
    const before = continues(run);
    if (before === undefined) return null;
    const found = yield* getRecordsWithoutLinks(projections, run.threadId, ["runs"], {
      runIds: [before],
    });
    const previous = found.runs[0];
    if (previous === undefined) return null;
    runs.push(previous);
    run = previous;
  }
  return null;
});

/**
 * Follows a summary: asking for it takes the offer away on every device, the message with it uses
 * the period up, and one that fails or is stopped brings the offer back.
 */
export const followCatchUp = Effect.fn("LeadCatchUp.follow")(function* (
  engine: Pick<OrchestratorV2["Service"], "dispatch">,
  projections: Store,
  event: OrchestrationV2DomainEvent,
) {
  if (event.type !== "run.created" && event.type !== "run.updated") return;
  const run = event.payload;
  const ended = ["completed", "failed", "interrupted", "cancelled"].includes(run.status);
  if (event.type === "run.updated" && !ended) return;
  if (!isCatchUpMessage(run.userMessageId) && continues(run) === undefined) return;
  const thread = yield* getThreadWithoutLinks(projections, run.threadId);
  if (!isLeadThread(thread)) return;
  const asked = yield* catchUpOf(projections, run);
  if (asked === null) return;

  const setTag = (tag: string, tagged: boolean) =>
    engine.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`server:catch-up:${event.id}:${tagged ? "set" : "clear"}:${tag}`),
      threadId: thread.id,
      tag,
      tagged,
    });
  const replace = Effect.fnUntraced(function* (tag: string, isOld: (tag: string) => boolean) {
    yield* setTag(tag, true);
    for (const old of thread.tags ?? []) if (isOld(old) && old !== tag) yield* setTag(old, false);
  });

  if (!ended) {
    for (const tag of thread.tags ?? []) if (isAwayTag(tag)) yield* setTag(tag, false);
    return;
  }
  const delivered = run.status === "completed" && (yield* reachedUser(projections, asked));
  if (delivered) {
    const startedMs = asked.runs
      .flatMap(({ startedAt }) => (startedAt === null ? [] : [DateTime.toEpochMillis(startedAt)]))
      .reduce((a, b) => Math.min(a, b), Number.MAX_SAFE_INTEGER);
    if (startedMs > (caughtUpAtOf(thread) ?? 0) && startedMs < Number.MAX_SAFE_INTEGER) {
      yield* replace(caughtUpTag(startedMs), isCaughtUpTag);
    }
    return;
  }
  yield* replace(catchUpRetryTag(DateTime.toEpochMillis(event.occurredAt)), isCatchUpRetryTag);
  const last = breakOf(thread);
  if (last !== null && last.backMs > (caughtUpAtOf(thread) ?? 0)) {
    yield* replace(awayTag(last.leftMs), isAwayTag);
  }
});

const reachedUser = Effect.fn("LeadCatchUp.reachedUser")(function* (
  projections: Store,
  asked: { readonly messageId: MessageId; readonly runs: ReadonlyArray<OrchestrationV2Run> },
) {
  const { turnItems } = yield* getRecordsWithoutLinks(
    projections,
    asked.runs[0]!.threadId,
    ["turnItems"],
    {
      turnItemRunIds: asked.runs.map(({ id }) => id),
      turnItemTypes: ["dynamic_tool"],
      turnItemStatuses: ["completed"],
    },
  );
  return turnItems.some((item) => item.type === "dynamic_tool" && showsUser(item));
});
