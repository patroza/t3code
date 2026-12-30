/**
 * Fork: what `t3_thread_import` does not carry when a thread moves to another machine. It goes
 * ahead of the import in parts, each small enough to be one short database write there.
 */
import * as Schema from "effect/Schema";

import { ThreadToolOverrides } from "./agentTools.ts";
import { EnvironmentId, NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { ThreadIssueLink } from "./issue.ts";
import {
  OrchestratorMcpImportedMessage,
  OrchestratorMcpImportedSender,
} from "./orchestratorMcp.ts";
import {
  OrchestrationV2Notification,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2TurnItemJson,
} from "./orchestrationV2.ts";
import { ScheduledTask } from "./scheduledTask.ts";
import { ThreadPullRequestLink } from "./threadPullRequest.ts";
import { StoredThreadTags } from "./threadTags.ts";

export const MAX_IMPORT_PART_MESSAGES = 100;

/**
 * One thing the user said to a lead, under the number its brief uses. `message` is its place in
 * the moved history; `text` stands in where the history has no such message, as for an answer.
 */
const MovedStatement = Schema.Struct({
  number: NonNegativeInt,
  at: Schema.DateTimeUtcFromString,
  message: Schema.optionalKey(NonNegativeInt),
  text: Schema.optionalKey(Schema.String),
});
export type MovedStatement = typeof MovedStatement.Type;

/** A message that waited in the queue. `sender` is absent only on what the user typed. */
const MovedQueuedMessage = Schema.Struct({
  text: Schema.String,
  sender: Schema.optionalKey(OrchestratorMcpImportedSender),
  notification: Schema.optionalKey(OrchestrationV2Notification),
});

export const MovedThreadState = Schema.Struct({
  tags: StoredThreadTags,
  autoSettleDisabledAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastVisitedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  leadSince: Schema.NullOr(Schema.DateTimeUtcFromString),
  toolOverrides: Schema.optionalKey(ThreadToolOverrides),
  pullRequests: Schema.Array(ThreadPullRequestLink),
  issues: Schema.Array(ThreadIssueLink),
  lead: Schema.optionalKey(
    Schema.Struct({
      brief: Schema.NullOr(Schema.String),
      statements: Schema.Array(MovedStatement),
    }),
  ),
  cards: Schema.Array(
    Schema.Struct({
      request: OrchestrationV2RuntimeRequestJson,
      item: OrchestrationV2TurnItemJson,
    }),
  ),
  queue: Schema.Array(MovedQueuedMessage),
  scheduledTasks: Schema.Array(ScheduledTask),
});
export type MovedThreadState = typeof MovedThreadState.Type;

const digest = Schema.String.check(Schema.isMaxLength(128));

/** A message of the moved history. `said`: an agent sent it to the user with `send_to_user`. */
export const MovedMessage = Schema.Struct({
  ...OrchestratorMcpImportedMessage.fields,
  said: Schema.optionalKey(Schema.Literal(true)),
});
export type MovedMessage = typeof MovedMessage.Type;

export const ThreadImportPartInput = Schema.Struct({
  source: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    handoffId: Schema.String.check(Schema.isMaxLength(128)),
  }),
  part: Schema.Union([
    /** Names the history that follows. A different one than before starts over. */
    Schema.Struct({ type: Schema.Literal("begin"), digest, total: NonNegativeInt }),
    Schema.Struct({
      type: Schema.Literal("messages"),
      digest,
      from: NonNegativeInt,
      messages: Schema.Array(MovedMessage).check(Schema.isMaxLength(MAX_IMPORT_PART_MESSAGES)),
    }),
    /** Last, once every message is there. */
    Schema.Struct({ type: Schema.Literal("state"), digest, state: MovedThreadState }),
    /** The move was given up. */
    Schema.Struct({ type: Schema.Literal("discard") }),
  ]),
});
export type ThreadImportPartInput = typeof ThreadImportPartInput.Type;

export const ThreadImportPartResult = Schema.Struct({
  /** How many messages of the history are stored, so the sender goes on from there. */
  stored: NonNegativeInt,
  /** The thread itself is there already, so nothing more is taken. */
  landed: Schema.Boolean,
});
export type ThreadImportPartResult = typeof ThreadImportPartResult.Type;

/** What a move leaves on the machine it starts from, for the user to know before it starts. */
export const ThreadMoveLeaves = Schema.Struct({
  olderMessages: NonNegativeInt,
  ignoredFiles: Schema.Boolean,
  attachments: Schema.Boolean,
});
export type ThreadMoveLeaves = typeof ThreadMoveLeaves.Type;
