/**
 * Fork: a lead's conversation with the user, read apart from its history. Its threads wake it far
 * more often than the user writes, so the newest history window can hold none of their messages.
 */
import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { SourceRef } from "@t3tools/contracts/identity";
import {
  LEAD_THREAD_WS_METHODS,
  LeadThreadBriefError,
  LeadThreadMessagesError,
  QuestionSnoozeTellError,
} from "@t3tools/contracts/leadThreadRpc";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { checkInTaskId } from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { SNOOZE_TELL_MESSAGE_PREFIX } from "@t3tools/shared/questionSnooze";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { readLeadBrief } from "./LeadBriefStoreFork.ts";
import { makeLeadPushWsHandlers } from "./LeadPushFork.ts";
import { mayShowUser, showsUser } from "./LeadThreadShellFork.ts";
import { estimateSerializedBytes } from "./LiveStreamBudget.ts";
import { QuestionSnoozeTell, type QuestionSnoozeTellInput } from "./QuestionSnoozeTellFork.ts";
import type { ThreadManagementService } from "./ThreadManagementService.ts";

const MAX_MESSAGES = 20;
const MAX_ENCODED_BYTES = 256 * 1_024;
/** Prompts and tool rows looked through, so a thread without any message costs no full scan. */
const MAX_SCANNED = 5_000;

export const leadThreadRpcAggregates = {
  [LEAD_THREAD_WS_METHODS.leadThreadMessages]: "orchestration-v2",
  [LEAD_THREAD_WS_METHODS.leadThreadBrief]: "orchestration-v2",
  [LEAD_THREAD_WS_METHODS.leadPushSet]: "server",
  [LEAD_THREAD_WS_METHODS.leadPushTest]: "server",
  [LEAD_THREAD_WS_METHODS.leadNotifyConnect]: "server",
  [LEAD_THREAD_WS_METHODS.leadNotifyReply]: "server",
  [LEAD_THREAD_WS_METHODS.leadNotifyOver]: "server",
  [LEAD_THREAD_WS_METHODS.questionSnoozeTell]: "orchestration-v2",
} as const;

interface MessageRow {
  readonly id: TurnItemId;
  readonly run_id: string | null;
  readonly type: string;
}

export const readLeadMessages = Effect.fn("LeadThread.readMessages")(function* (
  getTurnItem: ThreadManagementService["Service"]["getTurnItem"],
  input: { readonly threadId: ThreadId; readonly beforeItemId: TurnItemId },
) {
  const sql = yield* SqlClient.SqlClient;
  const { threadId, beforeItemId } = input;
  const newest = yield* sql<MessageRow>`
    SELECT turn_item_id AS id, run_id, type FROM (
      SELECT turn_item_id, run_id, type, ordinal
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND inline_work_output >= 0
        AND ordinal < (
          SELECT ordinal FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${beforeItemId} AND thread_id = ${threadId}
        )
        AND (
          type = 'user_message'
          OR (type = 'dynamic_tool' AND status = 'completed' AND inline_work_output = 1)
        )
      ORDER BY ordinal DESC LIMIT ${MAX_SCANNED}
    ) item
    WHERE CASE type
      WHEN 'user_message' THEN (
        SELECT json_extract(stored.payload_json, '$.messageId')
            LIKE ${`${SNOOZE_TELL_MESSAGE_PREFIX}%`}
          OR (COALESCE(json_extract(stored.payload_json, '$.createdBy'), 'user') = 'user'
            AND COALESCE(json_extract(stored.payload_json, '$.scheduledTaskId'), '')
              NOT LIKE ${checkInTaskId("%")})
        FROM orchestration_v2_projection_turn_items stored
        WHERE stored.turn_item_id = item.turn_item_id
      )
      ELSE ${mayShowUser(sql, "item")}
    END
    LIMIT ${MAX_MESSAGES}
  `.pipe(NodeSqliteClient.readOnly);
  const items: Array<OrchestrationV2ProjectedTurnItem> = [];
  let bytes = 0;
  const add = Effect.fnUntraced(function* (itemId: TurnItemId) {
    const item = (yield* getTurnItem({ threadId, itemId }))?.item;
    if (item == null || (item.type === "dynamic_tool" && !showsUser(item))) return true;
    bytes += estimateSerializedBytes(item);
    if (bytes > MAX_ENCODED_BYTES) return false;
    items.push({
      position: 0,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: itemId,
      item,
    });
    return true;
  });
  const spokeIn = new Set<string>();
  for (const row of newest) {
    if (row.type !== "user_message") {
      if (row.run_id !== null) spokeIn.add(row.run_id);
    } else if (row.run_id !== null && !spokeIn.has(row.run_id)) {
      // The lead forgot `send_to_user`, or was no lead yet: its last reply is the answer.
      const [reply] = yield* sql<{ readonly id: TurnItemId }>`
        SELECT turn_item_id AS id FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND run_id = ${row.run_id} AND type = 'assistant_message'
        ORDER BY ordinal DESC LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
      spokeIn.add(row.run_id);
      if (reply !== undefined && !(yield* add(reply.id))) break;
    }
    if (!(yield* add(row.id))) break;
  }
  return items.reverse().map((item, position) => ({ ...item, position }));
});

export const makeLeadThreadWsHandlers = Effect.fnUntraced(function* (
  getTurnItem: ThreadManagementService["Service"]["getTurnItem"],
  sessionId: string,
  operateSource?: () => Effect.Effect<SourceRef | undefined, { readonly message: string }>,
) {
  const sql = yield* SqlClient.SqlClient;
  const snoozeTell = Option.getOrNull(yield* Effect.serviceOption(QuestionSnoozeTell));
  return {
    ...(yield* makeLeadPushWsHandlers(sessionId)),
    [LEAD_THREAD_WS_METHODS.questionSnoozeTell]: (input: Omit<QuestionSnoozeTellInput, "source">) =>
      snoozeTell === null
        ? Effect.fail(
            new QuestionSnoozeTellError({
              threadId: input.threadId,
              requestId: input.requestId,
              message: "Snoozing while telling the thread is not available on this server.",
            }),
          )
        : (operateSource === undefined ? Effect.undefined : operateSource()).pipe(
            Effect.mapError(
              (cause) =>
                new QuestionSnoozeTellError({
                  threadId: input.threadId,
                  requestId: input.requestId,
                  message: cause.message,
                  cause,
                }),
            ),
            Effect.flatMap((source) =>
              snoozeTell.tell({
                ...input,
                ...(source === undefined ? {} : { source }),
              }),
            ),
          ),
    [LEAD_THREAD_WS_METHODS.leadThreadMessages]: (input: Parameters<typeof readLeadMessages>[1]) =>
      readLeadMessages(getTurnItem, input).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(
          (cause) =>
            new LeadThreadMessagesError({
              threadId: input.threadId,
              message: "Failed to load the lead's messages",
              cause,
            }),
        ),
      ),
    [LEAD_THREAD_WS_METHODS.leadThreadBrief]: ({ threadId }: { readonly threadId: ThreadId }) =>
      readLeadBrief(threadId).pipe(
        Effect.map((brief) => ({ brief })),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(
          (cause) =>
            new LeadThreadBriefError({
              threadId,
              message: "Failed to load the lead's brief",
              cause,
            }),
        ),
      ),
  };
});
