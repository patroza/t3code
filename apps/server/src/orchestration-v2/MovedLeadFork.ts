/**
 * Fork: what a lead knew before it moved here. Its brief names the user's statements by number,
 * counted over everything the thread ever held, and part of that stays on the other machine. So
 * the numbered list comes along, in a table of its own that no client reads.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { parseBrief } from "./LeadBriefFork.ts";

/** The place in the moved history a message id names, or null for one written here. */
export const movedMessageIndex = (threadId: string, messageId: string): number | null => {
  if (!messageId.startsWith(`${threadId}:`)) return null;
  const place = messageId.slice(threadId.length + 1);
  return /^\d{6,}$/.test(place) ? Number(place) : null;
};

const MovedLead = Schema.fromJsonString(
  Schema.Struct({
    brief: Schema.NullOr(Schema.String),
    statements: Schema.Array(
      Schema.Struct({
        number: Schema.Int,
        at: Schema.DateTimeUtcFromString,
        message: Schema.optionalKey(Schema.Int),
        text: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
const decodeMovedLead = Schema.decodeEffect(MovedLead);
export const encodeMovedLead = Schema.encodeEffect(MovedLead);

/** Null for a lead that was always here. */
export const readMovedLead = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql<{ readonly text: string }>`
    SELECT lead_json AS text FROM t3_fork_moved_leads WHERE thread_id = ${threadId}`;
  return rows[0] === undefined ? null : yield* decodeMovedLead(rows[0].text);
});

/** Whether this lead moved here and no provider has had a turn of it yet, so its context is empty. */
export const isNewHere = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql`
    SELECT 1 FROM t3_fork_moved_leads
    WHERE thread_id = ${threadId}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.promptDropped') IS NOT 1
      )`;
  return rows.length > 0;
});

interface Row {
  readonly number: number;
  readonly at: DateTime.Utc;
  readonly text: string;
  readonly runId: string | null;
  readonly messageId: string | null;
  readonly reached: number;
}

/** The statements under the numbers they had before the move, and later ones counted on from there. */
export const withMovedStatements = (
  threadId: ThreadId,
  moved: Effect.Success<ReturnType<typeof readMovedLead>>,
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> => {
  if (moved === null) return rows;
  const texts = new Map<number, Row>();
  const later: Array<Row> = [];
  for (const row of rows) {
    const index = row.messageId === null ? null : movedMessageIndex(threadId, row.messageId);
    if (index === null) later.push(row);
    else texts.set(index, row);
  }
  // What the brief covers counts too: a statement below it would pass for one it has read, and the
  // last one it covers may be gone from the list since.
  const covered = moved.brief === null ? 0 : (parseBrief(moved.brief)?.through ?? 0);
  const base = Math.max(covered, ...moved.statements.map(({ number }) => number));
  const first = later[0]?.number ?? 0;
  return [
    ...moved.statements.map(({ number, at, message, text }): Row => {
      const row = message === undefined ? undefined : texts.get(message);
      return {
        number,
        at,
        text: text ?? row?.text ?? "",
        runId: null,
        messageId: row?.messageId ?? null,
        reached: 1,
      };
    }),
    ...later.map((row) => ({ ...row, number: base + 1 + row.number - first })),
  ];
};
