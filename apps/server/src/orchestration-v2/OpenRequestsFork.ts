/** Fork: puts what a thread asks the user on its list row. See contracts/src/openRequestsFork.ts. */
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2PendingRuntimeRequestSummary as Summary,
} from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const MAX_REQUESTS = 8;
/** A bound on the read, far above what anyone leaves open. */
const MAX_COUNTED = 100;
/** A row is sent again on each change of its thread, so a large question stays with the thread. */
const MAX_ENCODED_LENGTH = 16 * 1_024;

/** Column of the shell read: the pending requests of thread `t`, each with its card. */
export const openRequestRows = (sql: SqlClient.SqlClient) => sql`(
  SELECT json_group_array(json_object(
    'request', json(asked.payload_json),
    'item', json(CASE WHEN asked.place <= ${sql.literal(String(MAX_REQUESTS))} THEN (
      SELECT CASE WHEN length(item.payload_json) <= ${2 * MAX_ENCODED_LENGTH}
        THEN item.payload_json END
      FROM orchestration_v2_projection_turn_items item
      WHERE item.node_id = asked.node_id AND item.thread_id = t.thread_id
        AND item.type IN ('approval_request', 'user_input_request')
        AND json_extract(item.payload_json, '$.requestId') = asked.runtime_request_id
      ORDER BY item.ordinal DESC LIMIT 1
    ) END)
  ))
  FROM (
    SELECT payload_json, node_id, runtime_request_id,
      row_number() OVER (ORDER BY created_at, runtime_request_id) AS place
    FROM orchestration_v2_projection_runtime_requests
    WHERE thread_id = t.thread_id AND status = 'pending'
    ORDER BY created_at, runtime_request_id LIMIT ${sql.literal(String(MAX_COUNTED))}
  ) asked
)`;

const decodeRows = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        request: Schema.Record(Schema.String, Schema.Unknown),
        item: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  ),
);
const decodeOpen = Schema.decodeUnknownOption(
  Schema.Struct({ open: OrchestrationV2PendingRuntimeRequestSummary.fields.open }),
);

/** Requests no app has a card for. See derivePendingThreadRequests in client-runtime. */
const WITHOUT_CARD: ReadonlySet<unknown> = new Set(["auth_refresh", "dynamic_tool_call"]);

/**
 * Adds all of it or only the ids: a client that reads it does not look for more. Only the ids also
 * for a secret or link card, which is no runtime request.
 */
export function withOpenRequests(summary: Summary | null, rowsJson: string | null): Summary | null {
  if (summary === null || rowsJson === null) return summary;
  const decoded = decodeRows(rowsJson);
  if (Option.isNone(decoded)) return summary;
  const rows = decoded.value;
  const idsOnly = () => ({
    ...summary,
    openIds: rows.flatMap(({ request }) =>
      WITHOUT_CARD.has(request.kind) ? [] : [RuntimeRequestId.make(String(request.id))],
    ),
  });
  if (rows.length > MAX_REQUESTS || !rows.some(({ request }) => request.id === summary.id)) {
    return idsOnly();
  }
  if (rows.some(({ request, item }) => request.kind === "user_input" && item === null)) {
    // Alone, the row names it already.
    return rows.length === 1 ? summary : idsOnly();
  }
  const open = Option.getOrUndefined(
    decodeOpen({
      open: rows.map(({ request, item }) => ({
        ...item,
        id: request.id,
        kind: request.kind,
        createdAt: request.createdAt,
        responseCapability: request.responseCapability,
      })),
    }),
  )?.open;
  return open === undefined || JSON.stringify(open).length > MAX_ENCODED_LENGTH
    ? idsOnly()
    : { ...summary, open };
}
