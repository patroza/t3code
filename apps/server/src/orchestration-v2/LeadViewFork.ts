/** Fork: ws.ts's hooks for a lead sent without the content of its hidden rows (shared/src/leadView.ts). */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts/orchestrationV2";
import { leadViewLogId, leadViewStreamItem, withoutLeadView } from "@t3tools/shared/leadView";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { newestRecord } from "../persistence/leadRecordsFork.ts";
import { isLead } from "./LeadThreadShellFork.ts";
import { flagIs, leadThreadsOn } from "./LeadThreadTurnFork.ts";
import { isThreadReplayRawPayloadSafe, THREAD_RESUME_MAX_REPLAY_EVENTS } from "./ThreadStream.ts";

/**
 * A lead passes upstream's 128 events within minutes; without bodies far more still fit. Beyond
 * this size the whole small view is the smaller answer, so nothing is read to find that out.
 */
const MAX_REPLAY_EVENTS = 1_024;
const MAX_RAW_PAYLOAD_BYTES = 3 * 1_024 * 1_024;

type Item = OrchestrationV2ThreadStreamItem;

const FULL_VIEW = {
  maxReplayEvents: THREAD_RESUME_MAX_REPLAY_EVENTS,
  isRawPayloadSafe: isThreadReplayRawPayloadSafe,
  /** What upstream's own limit on the finished replay is told. */
  countedEvents: (count: number) => count,
  // An id of the small view stays unknown here, so its holder gets a whole snapshot.
  cursorLogId: (eventLogId: string | undefined) => eventLogId,
  logId: (eventLogId: string) => eventLogId,
  /** Missed events up to here need no pull requests of their own. */
  leanRecordsBefore: (
    _range: Parameters<typeof newestRecord>[1],
  ): Effect.Effect<number | undefined> => Effect.undefined,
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
  leanRecordsBefore: (range) => newestRecord(sql, range),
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
