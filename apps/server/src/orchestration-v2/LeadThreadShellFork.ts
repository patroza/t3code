/** Fork: what a lead's shell says beyond a normal thread's, and what the sweeps read of leads. */
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import { SNOOZE_TELL_MESSAGE_PREFIX } from "@t3tools/shared/questionSnooze";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { leadThreadsOn } from "./LeadThreadTurnFork.ts";

const LED_BY_PREFIX = ledByTag("");

/** SQL twin of isLeadThread. The text test keeps other threads off the JSON read. */
export const isLead = (sql: SqlClient.SqlClient, alias: string) => {
  const thread = sql.literal(alias);
  return sql`(CASE
    WHEN instr(${thread}.payload_json, ${`"${LEAD_THREAD_TAG}"`}) = 0 THEN 0
    WHEN NOT json_valid(${thread}.payload_json) THEN 0
    -- Spelled as ProjectionStore's indexedField, so a shell read takes it from the index.
    ELSE CASE WHEN json_valid(${thread}.payload_json) THEN json_extract(${thread}.payload_json, '$.lineage.relationshipToParent') END IS NOT 'subagent'
      AND EXISTS (
        SELECT 1 FROM json_each(${thread}.payload_json, '$.tags') tag
        WHERE tag.value = ${LEAD_THREAD_TAG}
      )
  END)`;
};

/**
 * SQL twin of withoutWaitingReports: this run is a report that waits for its lead. `thread` is the
 * thread's row in a query that has it, whose index answers whether it is a lead.
 */
export const waitsAsReport = (sql: SqlClient.SqlClient, alias: string, thread?: string) => {
  if (!leadThreadsOn()) return sql`0`;
  const run = sql.literal(alias);
  const ofLead =
    thread === undefined
      ? sql`EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads lead
          WHERE lead.thread_id = ${run}.thread_id AND ${isLead(sql, "lead")}
        )`
      : isLead(sql, thread);
  return sql`(CASE WHEN ${run}.status <> 'queued' THEN 0 ELSE EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages report
    WHERE report.message_id = json_extract(${run}.payload_json, '$.userMessageId')
      AND report.thread_id = ${run}.thread_id
      AND (
        json_extract(report.payload_json, '$.createdBy') IS NOT 'user'
        OR json_extract(report.payload_json, '$.scheduledTaskId') IS NOT NULL
      )
  ) AND ${ofLead} END)`;
};

/** SQL twin of isSnoozeTellMessageId, for reads of what the user said. */
export const isSnoozeNotice = (sql: SqlClient.SqlClient, messageId: string) =>
  sql`${sql.literal(messageId)} LIKE ${`${SNOOZE_TELL_MESSAGE_PREFIX}%`}`;

/** A settled lead still runs its threads, so they are not abandoned work. */
export const leadWorksWhileSettled = (sql: SqlClient.SqlClient, alias: string) =>
  leadThreadsOn() ? isLead(sql, alias) : sql`0`;

/** A lead never settles by itself while a thread under it, delegated or moved there, is open. */
export const leadHasOpenThread = (sql: SqlClient.SqlClient, alias: string) => {
  if (!leadThreadsOn()) return sql`0`;
  const thread = sql.literal(alias);
  return sql`(CASE WHEN ${isLead(sql, alias)} THEN EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads led
    WHERE led.deleted_at IS NULL AND led.archived_at IS NULL
      AND CASE WHEN json_valid(led.payload_json) THEN
        json_extract(led.payload_json, '$.settledOverride') IS NOT 'settled'
        AND (
          (
            json_extract(led.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            AND json_extract(led.payload_json, '$.lineage.parentThreadId') = ${thread}.thread_id
          )
          OR EXISTS (
            SELECT 1 FROM json_each(led.payload_json, '$.tags') tag
            WHERE tag.value = ${LED_BY_PREFIX} || substr(${thread}.thread_id, -48)
          )
        )
      ELSE 0 END
  ) ELSE 0 END)`;
};

const decodeLeadReplies = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      repliedAt: Schema.NullOr(Schema.String),
      tools: Schema.Array(
        Schema.Struct({
          toolName: Schema.NullOr(Schema.String),
          output: Schema.Unknown,
          at: Schema.String,
        }),
      ),
    }),
  ),
);

/**
 * Rows that can have shown the user something, for `showsUser` to confirm. By tool name first,
 * because other tools' results often quote these markers. "execute" is OpenCode's code mode.
 * The name comes from an index and CASE keeps the order: a tool's stored result can be large, and
 * a busy lead has thousands of them to look through.
 */
export const mayShowUser = (sql: SqlClient.SqlClient, alias: string) => {
  const item = sql.literal(alias);
  // Spelled as in the index, or SQLite reads the stored result for it.
  const toolName = sql.literal(
    "CASE WHEN named.type = 'dynamic_tool' AND json_valid(named.payload_json) THEN json_extract(named.payload_json, '$.toolName') END",
  );
  return sql`(CASE WHEN EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items named
      INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
    WHERE named.run_id IS ${item}.run_id AND named.ordinal = ${item}.ordinal
      AND named.turn_item_id = ${item}.turn_item_id AND named.inline_work_output >= 0
      AND (${toolName} LIKE '%send_to_user' OR ${toolName} LIKE '%html_render' OR ${toolName} = 'execute')
  ) THEN (
    SELECT stored.payload_json LIKE '%sentMessage%' OR stored.payload_json LIKE '%htmlRender%'
    FROM orchestration_v2_projection_turn_items stored
    WHERE stored.turn_item_id = ${item}.turn_item_id
  ) ELSE 0 END)`;
};

/**
 * What a lead last said to the user, for `leadShellFields`; NULL for every other thread. A few of
 * the newest candidates, because a failed call holds the markers too.
 */
export const leadReplies = (sql: SqlClient.SqlClient) =>
  leadThreadsOn()
    ? sql`CASE WHEN ${isLead(sql, "t")} THEN json_object(
        'repliedAt', (
          SELECT answered.completed_at FROM orchestration_v2_projection_runs answered
          WHERE answered.thread_id = t.thread_id AND answered.status = 'completed'
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages asked
              WHERE asked.run_id = answered.run_id AND asked.role = 'user'
                AND json_extract(asked.payload_json, '$.createdBy') = 'user'
                AND json_extract(asked.payload_json, '$.scheduledTaskId') IS NULL
                AND NOT ${isSnoozeNotice(sql, "asked.message_id")}
            )
          ORDER BY answered.ordinal DESC LIMIT 1
        ),
        'tools', json((
          SELECT json_group_array(json_object(
            'toolName', json_extract(said.payload_json, '$.toolName'),
            'output', json(said.payload_json -> '$.output'),
            'at', COALESCE(json_extract(said.payload_json, '$.completedAt'), said.updated_at)
          )) FROM (
            SELECT payload_json, updated_at FROM orchestration_v2_projection_turn_items item
              INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
            WHERE thread_id = t.thread_id
              AND inline_work_output >= 0 AND inline_work_output = 1
              AND type = 'dynamic_tool' AND status = 'completed'
              AND ${mayShowUser(sql, "item")}
            ORDER BY ordinal DESC LIMIT 5
          ) said
        ))
      ) END`
    : sql`NULL`;

/** A tool call that showed the user a message or page. */
export const showsUser = (item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): boolean =>
  sentMessageFromToolItem(item) !== undefined || htmlRenderFromToolItem(item) !== undefined;

/**
 * A lead's finished turn is quiet unless it answered the user or wrote to them, whatever its hidden
 * replies say. `leadSpokeAt` outlives the quiet turns after it, so an unread message stays unread.
 */
export const leadShellFields = (
  replies: string | null,
  run: {
    readonly status: OrchestrationV2ThreadShell["status"];
    readonly startedAt: DateTime.Utc | null;
    readonly quiet: boolean;
  },
): Effect.Effect<{
  readonly latestRunQuiet: boolean;
  readonly leadSpokeAt?: DateTime.Utc | null;
}> =>
  replies === null
    ? Effect.succeed({ latestRunQuiet: run.quiet })
    : decodeLeadReplies(replies).pipe(
        Effect.map(({ repliedAt, tools }) => {
          const times = [repliedAt, ...tools.filter(showsUser).map(({ at }) => at)].flatMap((at) =>
            at === null ? [] : [DateTime.makeUnsafe(at)],
          );
          const leadSpokeAt =
            times.length === 0 ? null : times.reduce((a, b) => DateTime.max(a, b));
          return {
            latestRunQuiet:
              run.status === "completed" &&
              (leadSpokeAt === null ||
                (run.startedAt !== null && DateTime.isLessThan(leadSpokeAt, run.startedAt))),
            leadSpokeAt,
          };
        }),
        Effect.orElseSucceed(() => ({ latestRunQuiet: run.quiet })),
      );

/** A lead's own shell fields. Empty for every other thread. */
export const leadShell = (state: {
  readonly thread: OrchestrationV2AppThread;
  readonly leadSpokeAt?: OrchestrationV2ThreadShell["leadSpokeAt"];
}): Pick<OrchestrationV2ThreadShell, "leadSpokeAt" | "leadSince"> => ({
  ...(state.leadSpokeAt == null ? {} : { leadSpokeAt: state.leadSpokeAt }),
  ...(state.thread.leadSince == null ? {} : { leadSince: state.thread.leadSince }),
});
