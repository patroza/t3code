/**
 * Fork: OrchestrationEventStore.ts's hooks for a lead that catches up. Each change of a thread
 * stores its whole record, and a lead's repeats hundreds of pull requests (860 KB for a busy one).
 * A later record replaces an earlier one, so in a catch-up only the newest needs that list.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/** The events a client answers by replacing the thread's record with their payload. */
const RECORD_EVENTS = [
  "thread.archived",
  "thread.unarchived",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.auto-settle-set",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.active-reordered",
  "thread.metadata-updated",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "thread.guest-share-updated",
  "thread.pull-request-synced",
  "thread.issue-synced",
  "thread.visited",
  "thread.tags-updated",
  "thread.tool-overrides-updated",
  "thread.marked-unread",
] as const satisfies ReadonlyArray<OrchestrationV2DomainEvent["type"]>;

/** Records before this sequence come without their pull requests. */
export interface LeanRecords {
  readonly leanRecordsBefore?: number | undefined;
}

const isLean = (sql: SqlClient.SqlClient, before: number) =>
  sql`orchestration_events.sequence < ${before} AND ${sql.in("event_type", RECORD_EVENTS)}`;

export const leanPayload = (
  sql: SqlClient.SqlClient,
  { leanRecordsBefore }: LeanRecords,
  payload: Statement.Fragment,
) =>
  leanRecordsBefore === undefined
    ? payload
    : sql`CASE WHEN ${isLean(sql, leanRecordsBefore)}
        THEN json_remove(orchestration_events.payload_json, '$.pullRequests')
        ELSE ${payload} END`;

/** Not measured: reading 860 KB to subtract it costs more than the exact number is worth. */
const LEAN_RECORD_BYTES = 8 * 1_024;

export const leanPayloadBytes = (
  sql: SqlClient.SqlClient,
  { leanRecordsBefore }: LeanRecords,
  bytes: Statement.Fragment,
) =>
  leanRecordsBefore === undefined
    ? bytes
    : sql`CASE WHEN ${isLean(sql, leanRecordsBefore)}
        THEN ${LEAN_RECORD_BYTES}
        ELSE ${bytes} END`;

/** The newest record among a thread's missed events. */
export const newestRecord = (
  sql: SqlClient.SqlClient,
  range: {
    readonly threadId: ThreadId;
    readonly afterSequence: number;
    readonly throughSequence: number;
  },
) =>
  sql<{ readonly sequence: number | null }>`
    SELECT MAX(sequence) AS sequence
    FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
    WHERE aggregate_kind = 'thread' AND application_event_version = 2
      AND stream_id = ${range.threadId}
      AND sequence > ${range.afterSequence} AND sequence <= ${range.throughSequence}
      AND ${sql.in("event_type", RECORD_EVENTS)}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.sequence ?? undefined),
    // Without it the records are read whole, which the size limit then judges.
    Effect.orElseSucceed(() => undefined),
  );
