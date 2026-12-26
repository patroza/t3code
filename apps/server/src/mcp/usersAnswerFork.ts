import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { isUsersQueuedAnswer } from "../orchestration-v2/UserCardAnswerFork.ts";
import { dispatchFailure } from "./threadAccess.ts";

/** Fork: `t3_queue` may edit queued messages, but not what the user answered on a card. */
export const refuseRewordingUsersAnswer = Effect.fnUntraced(function* (
  threads: ThreadManagementService["Service"],
  threadId: ThreadId,
  runId: RunId,
) {
  const { runs } = yield* threads
    .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
    .pipe(Effect.mapError(dispatchFailure));
  const messageId = runs.find((run) => run.id === runId)?.userMessageId;
  if (messageId === undefined) return;
  const messages = yield* threads
    .getMessagesById(threadId, [messageId])
    .pipe(Effect.mapError(dispatchFailure));
  if (!isUsersQueuedAnswer(messages.get(messageId))) return;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "This is the user's answer to a question. It cannot be edited.",
  });
});
