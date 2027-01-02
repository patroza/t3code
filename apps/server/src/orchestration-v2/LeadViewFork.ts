/** Fork: ws.ts's hooks for a lead sent without the content of its hidden rows (shared/src/leadView.ts). */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { leadViewLogId, leadViewStreamItem, withoutLeadView } from "@t3tools/shared/leadView";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { newestRecord } from "../persistence/leadRecordsFork.ts";
import { isLead } from "./LeadThreadShellFork.ts";
import { flagIs, leadThreadsOn } from "./LeadThreadTurnFork.ts";
import type { RecentEvents } from "./RecentEvents.ts";
import { isThreadReplayRawPayloadSafe, THREAD_RESUME_MAX_REPLAY_EVENTS } from "./ThreadStream.ts";

/**
 * A lead passes upstream's 128 events within minutes; without bodies far more still fit. Beyond
 * this size the whole small view is the smaller answer, so nothing is read to find that out.
 */
const MAX_REPLAY_EVENTS = 1_024;
const MAX_RAW_PAYLOAD_BYTES = 3 * 1_024 * 1_024;

/**
 * Highest buffered-progress sequence per thread for each RecentEvents instance.
 * Buffered provider progress is written only to projections (not orchestration_events), so
 * SQLite replay cannot prove coverage whenever buffered progress occurred after the cursor.
 */
const bufferedProgressThrough = new WeakMap<RecentEvents, Map<ThreadId, number>>();

export const recordBufferedProgress = (
  recent: RecentEvents,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
): void => {
  let byThread = bufferedProgressThrough.get(recent);
  if (!byThread) {
    byThread = new Map();
    bufferedProgressThrough.set(recent, byThread);
  }
  for (const { sequence, event } of events) {
    const prev = byThread.get(event.threadId) ?? 0;
    if (sequence > prev) byThread.set(event.threadId, sequence);
  }
};

const hasUnloggedProgress = (
  recent: RecentEvents,
  threadId: ThreadId,
  afterSequence: number,
): boolean => (bufferedProgressThrough.get(recent)?.get(threadId) ?? 0) > afterSequence;

type Item = OrchestrationV2ThreadStreamItem;

const FULL_VIEW = {
  maxReplayEvents: THREAD_RESUME_MAX_REPLAY_EVENTS,
  isRawPayloadSafe: isThreadReplayRawPayloadSafe,
  /** What upstream's own limit on the finished replay is told. */
  countedEvents: (count: number) => count,
  // An id of the small view stays unknown here, so its holder gets a whole snapshot.
  cursorLogId: (eventLogId: string | undefined) => eventLogId,
  logId: (eventLogId: string) => eventLogId,
  /** Read persisted lead events evicted from the 256-event in-memory ring, plus any live tail. */
  replayEvicted: (
    _applicationEvents: OrchestrationEventStore["Service"],
    _threadId: ThreadId,
    _afterSequence: number,
    _highWater: number,
  ): Effect.Effect<
    ReadonlyArray<OrchestrationV2StoredEvent> | undefined,
    Effect.Error<OrchestrationEventStore["Service"]["prunedThroughSequence"]>
  > => Effect.undefined,
  items: <A extends Item>(items: ReadonlyArray<A>): ReadonlyArray<A> => items,
  stream: <E, R>(stream: Stream.Stream<Item, E, R>) => stream,
};

const leadView = (sql: SqlClient.SqlClient): typeof FULL_VIEW => ({
  maxReplayEvents: MAX_REPLAY_EVENTS,
  isRawPayloadSafe: (bytes) => bytes <= MAX_RAW_PAYLOAD_BYTES,
  countedEvents: (count) => (count <= MAX_REPLAY_EVENTS ? 0 : count),
  cursorLogId: withoutLeadView,
  logId: leadViewLogId,
  items: (items) => items.map((item) => leadViewStreamItem(item) as typeof item),
  replayEvicted: Effect.fn("LeadViewFork.replayEvicted")(
    function* (applicationEvents, threadId, afterSequence, highWater) {
      const { recent } = applicationEvents;
      if (
        !recent.live ||
        hasUnloggedProgress(recent, threadId, afterSequence) ||
        afterSequence <= (recent.rejectedThrough.get(threadId) ?? -1)
      ) {
        return undefined;
      }
      const prunedThrough = yield* applicationEvents.prunedThroughSequence;
      if (afterSequence < highWater && afterSequence < prunedThrough) return undefined;
      const range = { threadId, afterSequence, throughSequence: highWater };
      const leanRecordsBefore = yield* newestRecord(sql, range);
      const stats = yield* applicationEvents.getAgentReplayStats({
        ...range,
        maxEvents: MAX_REPLAY_EVENTS,
        leanRecordsBefore,
      });
      if (stats.eventCount > MAX_REPLAY_EVENTS || stats.rawPayloadBytes > MAX_RAW_PAYLOAD_BYTES) {
        return undefined;
      }
      const disk = yield* applicationEvents
        .readAgentEvents({
          ...range,
          limit: MAX_REPLAY_EVENTS + 1,
          leanRecordsBefore,
          skipUnknownEventTypes: true,
        })
        .pipe(
          Stream.runCollect,
          Effect.map((events) => Array.from(events)),
        );
      if (
        hasUnloggedProgress(recent, threadId, afterSequence) ||
        afterSequence <= (recent.rejectedThrough.get(threadId) ?? -1) ||
        afterSequence < (yield* applicationEvents.prunedThroughSequence)
      ) {
        return undefined;
      }
      const lastDisk = disk.at(-1)?.sequence ?? afterSequence;
      if (lastDisk >= highWater) return disk;
      const tail = recent.thread(threadId, lastDisk, highWater);
      return tail === undefined ? undefined : [...disk, ...tail];
    },
  ),
  stream: Stream.map(leadViewStreamItem),
});

/** Off with `T3CODE_FEATURE_FLAGS=lead_small_view=false`; every client then gets whole leads. */
const isOn = () => leadThreadsOn() && !flagIs(process.env, "lead_small_view", "false|0|off");

export const threadViewFor = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly leadView?: boolean;
}) {
  if (input.leadView !== true || !isOn()) return FULL_VIEW;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sql)) return FULL_VIEW;
  const lead = yield* sql.value<{ readonly lead: number }>`
    SELECT ${isLead(sql.value, "t")} AS lead
    FROM orchestration_v2_projection_threads t WHERE t.thread_id = ${input.threadId}
  `.pipe(
    NodeSqliteClient.readOnly,
    // The whole thread is always a right answer.
    Effect.orElseSucceed(() => []),
  );
  return lead[0]?.lead === 1 ? leadView(sql.value) : FULL_VIEW;
});
