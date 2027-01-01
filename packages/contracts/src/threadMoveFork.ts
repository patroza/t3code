/**
 * Fork: what `t3_thread_import` does not carry when a thread moves to another machine. It goes
 * ahead of the import in parts, each small enough to be one short database write there.
 */
import * as Schema from "effect/Schema";

import { ThreadToolOverrides } from "./agentTools.ts";
import { EnvironmentId, NonNegativeInt, RunId, ThreadId } from "./baseSchemas.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ThreadIssueLink } from "./issue.ts";
import { LeadHeard } from "./leadPlaceFork.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestratorMcpImportedMessage,
  OrchestratorMcpImportedSender,
} from "./orchestratorMcp.ts";
import {
  OrchestrationV2AppThread,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2Notification,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2SubagentJson,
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

/** T3's note that the user put a question off. Stored under the user's name, but not their words. */
const snoozeNotice = Schema.optionalKey(Schema.Literal(true));

/** A message that waited in the queue. Without `sender` or `snoozeNotice` the user typed it. */
const MovedQueuedMessage = Schema.Struct({
  text: Schema.String,
  sender: Schema.optionalKey(OrchestratorMcpImportedSender),
  snoozeNotice,
  notification: Schema.optionalKey(OrchestrationV2Notification),
  context: Schema.optionalKey(OrchestrationMessageContext),
  /** Absent when it takes the one the thread has when it starts. */
  modelSelection: Schema.optionalKey(ModelSelection),
  /** It was on hold, as after Stop, and starts only when the user sends it. */
  held: Schema.optionalKey(Schema.Literal(true)),
  /** The run it had where it waited, by which a parent knows its task. Older versions leave it out. */
  runId: Schema.optionalKey(RunId),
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
  /** Who it works for, and its record of the threads that work for it. */
  family: Schema.optionalKey(
    Schema.Struct({
      parent: Schema.NullOr(OrchestrationV2DelegatedFrom),
      /** The lead whose tag it has. That can be another than its parent, or the only one. */
      leadTag: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
      tasks: Schema.Array(OrchestrationV2SubagentJson),
      /** Where it was before the user put it under that lead. */
      place: OrchestrationV2AppThread.fields.leadPlace,
    }),
  ),
});
export type MovedThreadState = typeof MovedThreadState.Type;

const digest = Schema.String.check(Schema.isMaxLength(128));

/**
 * A message of the moved history. `said`: an agent sent it to the user with `send_to_user`.
 * `heard`: it is a note of what the user wrote to a thread of this lead. Older versions take it for
 * a message of T3 Code's.
 */
export const MovedMessage = Schema.Struct({
  ...OrchestratorMcpImportedMessage.fields,
  said: Schema.optionalKey(Schema.Literal(true)),
  heard: Schema.optionalKey(LeadHeard),
  snoozeNotice,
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
  /** The thread is there or being written, so nothing more is taken and the import will find it. */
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
