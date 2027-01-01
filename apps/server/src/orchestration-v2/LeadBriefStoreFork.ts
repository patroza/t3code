/** Fork: what a lead's brief is made of, read from the thread's own messages. */
import type { LeadBrief } from "@t3tools/contracts/leadThreadRpc";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { LEAD_FRESH_MESSAGE_PREFIX, LEAD_NOTE_MESSAGE_PREFIX } from "@t3tools/shared/leadThreads";
import { readMovedLead, withMovedStatements } from "./MovedLeadFork.ts";
import { parseBrief, type StoredBrief, type UserStatement } from "./LeadBriefFork.ts";
import { isSnoozeNotice } from "./LeadThreadShellFork.ts";

export {
  LEAD_FRESH_MESSAGE_PREFIX as FRESH_MESSAGE_PREFIX,
  LEAD_NOTE_MESSAGE_PREFIX as NOTE_MESSAGE_PREFIX,
};

// These reads go through every message of a lead. Read from disk that took up to 34 s, and on the
// writer, the default, every write of the server waited for it: hence `readOnly` on each.

/** The run reached the lead and was not taken back. */
const reached = (sql: SqlClient.SqlClient) => sql`
  (r.run_id IS NULL OR (
    r.status NOT IN ('queued', 'rolled_back')
    AND NOT (r.status = 'cancelled' AND json_extract(r.payload_json, '$.startedAt') IS NULL)
  ))`;

/** The text of the brief the lead's current context began with, or null when it never started fresh. */
export const latestBriefText = Effect.fn("LeadBrief.latestText")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly text: string }>`
    SELECT json_extract(m.payload_json, '$.text') AS text
    FROM orchestration_v2_projection_runs r
    JOIN orchestration_v2_projection_messages m
      ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
    -- Spelled as orchestration_v2_projection_runs_fresh_context_idx.
    WHERE r.thread_id = ${threadId}
      AND json_valid(r.payload_json)
      AND json_extract(r.payload_json, '$.freshContext') = 1
      AND m.message_id LIKE ${`${LEAD_FRESH_MESSAGE_PREFIX}%`}
      AND ${reached(sql)}
    ORDER BY r.ordinal DESC LIMIT 1`;
  return rows[0]?.text ?? (yield* readMovedLead(sql, threadId))?.brief ?? null;
}, readOnly);

export const latestBrief = (threadId: ThreadId) =>
  Effect.map(latestBriefText(threadId), (text) => (text === null ? null : parseBrief(text)));

/** Whether the turn that began this run's fresh context never reached the provider, so it is empty. */
export const contextIsStillEmpty = Effect.fn("LeadBrief.contextIsStillEmpty")(function* (
  threadId: ThreadId,
  runId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_runs own
    JOIN orchestration_v2_projection_runs r
      ON json_extract(r.payload_json, '$.providerThreadId')
        = json_extract(own.payload_json, '$.providerThreadId')
    -- Spelled as orchestration_v2_projection_runs_fresh_context_idx.
    WHERE r.thread_id = ${threadId}
      AND json_valid(r.payload_json)
      AND json_extract(r.payload_json, '$.freshContext') = 1
      AND own.run_id = ${runId}
      AND r.ordinal < own.ordinal
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_turns t
        WHERE t.provider_thread_id = json_extract(own.payload_json, '$.providerThreadId')
          AND json_extract(t.payload_json, '$.promptDropped') IS NOT 1
      )
    LIMIT 1`;
  return rows.length > 0;
}, readOnly);

export type StatementRow = UserStatement & {
  readonly runId: string | null;
  readonly messageId: string | null;
};

const Answered = Schema.fromJsonString(
  Schema.Struct({
    questions: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        question: Schema.String,
        options: Schema.Array(
          Schema.Struct({ label: Schema.String, value: Schema.optional(Schema.String) }),
        ),
      }),
    ),
    answers: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
const decodeAnswered = Schema.decodeEffect(Answered);

const answerText = ({ questions, answers }: typeof Answered.Type): string =>
  questions
    .map(({ id, question, options }) => {
      const given = answers[id];
      const values = (Array.isArray(given) ? given : [given]).map((value) =>
        typeof value === "string"
          ? (options.find((option) => option.value === value)?.label ?? value)
          : JSON.stringify(value ?? null),
      );
      return `(answer to your question "${question}") ${values.join(", ")}`;
    })
    .join("\n");

/**
 * Everything the user said to this lead that reached it, their answers to its questions included.
 * Rows that did not reach it and snooze notices still take a number, so numbers never shift.
 */
export const userStatements = Effect.fn("LeadBrief.userStatements")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const messages = yield* sql<{
    readonly at: string;
    readonly text: string;
    readonly attachments: number;
    readonly reached: number;
    readonly runId: string | null;
    readonly messageId: string;
  }>`
    SELECT m.created_at AS at, json_extract(m.payload_json, '$.text') AS text,
      json_array_length(m.payload_json, '$.attachments') AS attachments,
      (${reached(sql)} AND NOT ${isSnoozeNotice(sql, "m.message_id")}) AS reached,
      m.run_id AS "runId", m.message_id AS "messageId"
    FROM orchestration_v2_projection_messages m
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id
    WHERE m.thread_id = ${threadId} AND m.role = 'user'
      AND json_extract(m.payload_json, '$.createdBy') = 'user'
      AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
      AND json_extract(m.payload_json, '$.notification') IS NULL
    ORDER BY m.created_at, m.message_id`;
  const answered = yield* sql<{
    readonly at: string;
    readonly runId: string | null;
    readonly json: string;
  }>`
    SELECT q.resolved_at AS at, i.run_id AS "runId", json_object(
      'questions', json(i.payload_json -> '$.questions'),
      'answers', json(q.payload_json -> '$.answers')
    ) AS json
    FROM orchestration_v2_projection_turn_items i
    JOIN orchestration_v2_projection_runtime_requests q
      ON q.runtime_request_id = json_extract(i.payload_json, '$.requestId')
    WHERE i.thread_id = ${threadId} AND i.type = 'user_input_request'
      AND q.status = 'resolved' AND q.resolved_at IS NOT NULL
      AND json_extract(q.payload_json, '$.answers') IS NOT NULL
      AND json_extract(i.payload_json, '$.answeredBy') IS NULL
      -- That answer is a message of its own.
      AND json_extract(i.payload_json, '$.responseMode') IS NOT 'message'`;
  const answers = yield* Effect.forEach(answered, ({ at, runId, json }) =>
    Effect.map(decodeAnswered(json), (value) => ({
      at,
      runId,
      messageId: null,
      reached: 1,
      text: answerText(value),
    })),
  );
  const rows = [
    ...messages.map(({ attachments, ...row }) => {
      // A comment on a quote is stored encoded in a link, but the lead reads and quotes the words.
      const text = assistantCitationsToPlainText(row.text);
      return {
        ...row,
        text: attachments > 0 ? `${text}\n(with ${attachments} attached files)` : text,
      };
    }),
    ...answers,
  ]
    .map((row) => ({ ...row, at: DateTime.makeUnsafe(row.at) }))
    .toSorted((a, b) => DateTime.toEpochMillis(a.at) - DateTime.toEpochMillis(b.at))
    .map((row, index) => ({ ...row, number: index + 1 }));
  return withMovedStatements(threadId, yield* readMovedLead(sql, threadId), rows)
    .filter((row) => row.reached === 1)
    .map(({ reached: _reached, ...row }): StatementRow => row);
}, readOnly);

interface Said {
  readonly at: DateTime.Utc;
  readonly text: string;
}

const decodeOutput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * What the lead last said to the user, oldest first: what it sent, or its last reply where it
 * answered them with nothing else, as the timeline shows it.
 */
export const saidToUser = Effect.fn("LeadBrief.saidToUser")(function* (
  threadId: ThreadId,
  askedRunIds: ReadonlyArray<string>,
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly runId: string | null;
    readonly toolName: string | null;
    readonly output: string | null;
    readonly at: string;
  }>`
    SELECT run_id AS "runId", json_extract(payload_json, '$.toolName') AS "toolName",
      payload_json -> '$.output' AS output,
      COALESCE(json_extract(payload_json, '$.completedAt'), updated_at) AS at
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId} AND type = 'dynamic_tool' AND status = 'completed'
      AND payload_json LIKE '%sentMessage%'
    ORDER BY ordinal DESC LIMIT ${limit}`;
  const spokeIn = new Set<string | null>();
  const sent = rows.flatMap(({ runId, toolName, output, at }): ReadonlyArray<Said> => {
    const decoded = decodeOutput(output);
    const text =
      decoded._tag === "None"
        ? undefined
        : sentMessageFromToolItem({ toolName, output: decoded.value });
    if (text === undefined) return [];
    spokeIn.add(runId);
    return [{ at: DateTime.makeUnsafe(at), text }];
  });
  const silent = [...new Set(askedRunIds)].filter((runId) => !spokeIn.has(runId));
  const replies = yield* Effect.forEach(
    silent,
    (runId) => sql<{ readonly at: string; readonly text: string }>`
      SELECT updated_at AS at, json_extract(payload_json, '$.text') AS text
      FROM orchestration_v2_projection_turn_items
      WHERE run_id = ${runId} AND thread_id = ${threadId} AND type = 'assistant_message'
      ORDER BY ordinal DESC LIMIT 1`,
  );
  return [
    ...sent,
    ...replies
      .flat()
      .filter(({ text }) => /[\p{L}\p{N}]/u.test(text))
      .map(({ at, text }): Said => ({ at: DateTime.makeUnsafe(at), text })),
  ];
}, readOnly);

/**
 * What other agents and T3 Code told the lead after `since`, oldest first. One that came while the
 * lead wrote its note waited, and reached it in a turn after that.
 */
export const noticesSince = Effect.fn("LeadBrief.noticesSince")(function* (
  threadId: ThreadId,
  since: DateTime.Utc,
  exceptRunId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly at: string; readonly text: string }>`
    SELECT m.created_at AS at, json_extract(m.payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages m
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id
    WHERE m.thread_id = ${threadId} AND m.role = 'user'
      AND MAX(m.created_at, COALESCE(json_extract(r.payload_json, '$.startedAt'), ''))
        > ${DateTime.formatIso(since)}
      AND m.run_id IS NOT ${exceptRunId}
      AND (json_extract(m.payload_json, '$.createdBy') <> 'user'
        OR ${isSnoozeNotice(sql, "m.message_id")})
      AND m.message_id NOT LIKE ${`${LEAD_NOTE_MESSAGE_PREFIX}%`}
      AND m.message_id NOT LIKE ${`${LEAD_FRESH_MESSAGE_PREFIX}%`}
      AND ${reached(sql)}
    ORDER BY m.created_at, m.message_id`;
  return rows.map(({ at, text }): Said => ({ at: DateTime.makeUnsafe(at), text }));
}, readOnly);

/** The brief as the user reads it. */
export const readLeadBrief = Effect.fn("LeadBrief.read")(function* (threadId: ThreadId) {
  const stored: StoredBrief | null = yield* latestBrief(threadId);
  if (stored === null) return null;
  const unsorted = new Set(stored.unsorted);
  const kept = unsorted.size === 0 ? [] : yield* userStatements(threadId);
  return {
    writtenAt: stored.writtenAt,
    goal: stored.goal,
    decisions: stored.decisions.map((decision) => ({
      ...decision,
      about: decision.about === "" ? null : decision.about,
    })),
    rules: stored.rules,
    doneWhen: stored.doneWhen,
    openQuestions: stored.openQuestions,
    passedOn: stored.passedOn.map((words) => ({ ...words, about: words.about || null })),
    promises: stored.promises.map(({ text, merged = [] }) =>
      [text, ...merged.map((part) => `+ ${part}`)].join("\n"),
    ),
    ruleStates: (stored.ruleStates ?? []).flatMap(({ id, state, detail }) => {
      const wish = [...stored.decisions, ...stored.passedOn].find((one) => one.id === id);
      return state === "none" || state === "once" || wish === undefined
        ? []
        : [{ id, quote: wish.quote, state, detail }];
    }),
    checks: (stored.checks ?? []).map(({ check, wishes, yesPassedOnBy = null }) => ({
      check,
      wishes,
      yesPassedOnBy,
    })),
    unsorted: kept
      .filter(({ number }) => unsorted.has(number))
      .map(({ number, at, text }) => ({ id: String(number), at, quote: text, about: null })),
    unreadCount: stored.unread.length,
  } satisfies LeadBrief;
});
