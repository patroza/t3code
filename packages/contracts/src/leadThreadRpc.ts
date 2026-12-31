/** Fork: lead threads. Merged into `WsRpcGroup`. */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import {
  EnvironmentId,
  NonNegativeInt,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "./baseSchemas.ts";
import { OrchestrationV2ProjectedTurnItem } from "./orchestrationV2.ts";

/** Something the user said, kept word for word. `about` is what it answers, in the lead's words. */
export const LeadBriefQuote = Schema.Struct({
  id: Schema.String,
  at: Schema.DateTimeUtc,
  quote: Schema.String,
  about: Schema.NullOr(Schema.String),
});
export type LeadBriefQuote = typeof LeadBriefQuote.Type;

/** Fork: what a lead thread carries over when it continues with a fresh context. */
export const LeadBrief = Schema.Struct({
  writtenAt: Schema.DateTimeUtc,
  goal: Schema.String,
  decisions: Schema.Array(LeadBriefQuote),
  rules: Schema.Array(Schema.String),
  doneWhen: Schema.Array(Schema.String),
  openQuestions: Schema.Array(Schema.String),
  /** What the user said elsewhere, as another agent told the lead. Older servers send neither. */
  passedOn: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        quote: Schema.String,
        by: Schema.String,
        about: Schema.NullOr(Schema.String),
      }),
    ),
  ),
  promises: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Wishes about code whose lint rule or test is planned, being built or working. */
  ruleStates: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        quote: Schema.String,
        state: Schema.String,
        detail: Schema.String,
      }),
    ),
  ),
  /** Lint rules and tests that enforce wishes which left the brief. */
  checks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        check: Schema.String,
        wishes: NonNegativeInt,
        /** Null when the user agreed to that in this thread. */
        yesPassedOnBy: Schema.NullOr(Schema.String),
      }),
    ),
  ),
  /** Messages the lead did not sort into the parts above, so they are kept in full. */
  unsorted: Schema.Array(LeadBriefQuote),
  /** Older messages of the user the lead has not read back yet. */
  unreadCount: NonNegativeInt,
});
export type LeadBrief = typeof LeadBrief.Type;

export const LEAD_THREAD_WS_METHODS = {
  leadThreadMessages: "leadThread.messages",
  leadThreadBrief: "leadThread.brief",
  leadPushSet: "leadPush.set",
  leadPushTest: "leadPush.test",
  leadNotifyConnect: "leadNotify.connect",
  leadNotifyReply: "leadNotify.reply",
  leadNotifyOver: "leadNotify.over",
  questionSnoozeTell: "questionSnooze.tell",
} as const;

export class LeadThreadMessagesError extends Schema.TaggedError<LeadThreadMessagesError>()(
  "LeadThreadMessagesError",
  { threadId: ThreadId, message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export class LeadThreadBriefError extends Schema.TaggedError<LeadThreadBriefError>()(
  "LeadThreadBriefError",
  { threadId: ThreadId, message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** Expo's address of one app on one phone. Whoever knows it can notify that phone. */
export const LeadPushToken = Schema.String.check(
  Schema.isPattern(/^Expo(?:nent)?PushToken\[[\w-]{1,128}\]$/),
);

export const LeadPushSetInput = Schema.Struct({
  token: LeadPushToken,
  on: Schema.Boolean,
  /** Sends the question's text along, through Expo and Apple. */
  includeQuestion: Schema.Boolean,
  /** This build can answer from the notification. Absent from older apps. */
  answers: Schema.optional(Schema.Boolean),
});
export type LeadPushSetInput = typeof LeadPushSetInput.Type;

/** Why a test did not arrive. "apple-key": the Expo project has no key to send to Apple with. */
export const LeadPushProblem = Schema.Literals([
  "apple-key",
  "unregistered",
  "unreachable",
  "refused",
]);
export type LeadPushProblem = typeof LeadPushProblem.Type;

export class LeadPushError extends Schema.TaggedError<LeadPushError>()("LeadPushError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class QuestionSnoozeTellError extends Schema.TaggedError<QuestionSnoozeTellError>()(
  "QuestionSnoozeTellError",
  {
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** What a server sends an app that can show system notifications. */
export const LeadNotifyEvent = Schema.Union([
  /** How long ago the user last used the app. */
  Schema.Struct({ type: Schema.Literal("ask"), id: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("show"),
    id: Schema.String,
    /** Null when several leads wait, or only another machine knows the lead. */
    lead: Schema.NullOr(
      Schema.Struct({
        environmentId: EnvironmentId,
        threadId: ThreadId,
        title: Schema.NullOr(Schema.String),
      }),
    ),
    leadCount: NonNegativeInt,
    /** Takes the place of what this app shows under the id. The user heard of it already. */
    quiet: Schema.optional(Schema.Boolean),
    /** One line to show. Null for an approval or several questions, absent from older servers. */
    question: Schema.optional(Schema.NullOr(Schema.String)),
    /** What a click leads to. Null when it is about several things, absent from older servers. */
    asked: Schema.optional(
      Schema.NullOr(
        Schema.Struct({ threadId: ThreadId, requestId: Schema.NullOr(RuntimeRequestId) }),
      ),
    ),
  }),
  /** Answered, or shown elsewhere by now. */
  Schema.Struct({ type: Schema.Literal("close"), id: Schema.String }),
]);
export type LeadNotifyEvent = typeof LeadNotifyEvent.Type;

export const LeadNotifyReply = Schema.Struct({
  /** Of the event it answers. */
  id: Schema.String,
  idleMs: NonNegativeInt,
  /** Since the last click, key, touch or scroll in T3 itself. Older apps leave it out. */
  appIdleMs: Schema.optional(NonNegativeInt),
  /** For "show": the system displayed it, or the user is looking at the lead. */
  shown: Schema.Boolean,
});
export type LeadNotifyReply = typeof LeadNotifyReply.Type;

export const LeadThreadRpcGroup = RpcGroup.make(
  /** The last messages to and from the user before an item, oldest first. A bounded number. */
  Rpc.make(LEAD_THREAD_WS_METHODS.leadThreadMessages, {
    payload: Schema.Struct({ threadId: ThreadId, beforeItemId: TurnItemId }),
    success: Schema.Array(OrchestrationV2ProjectedTurnItem),
    error: Schema.Union([LeadThreadMessagesError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(LEAD_THREAD_WS_METHODS.leadThreadBrief, {
    payload: Schema.Struct({ threadId: ThreadId }),
    success: Schema.Struct({ brief: Schema.NullOr(LeadBrief) }),
    error: Schema.Union([LeadThreadBriefError, EnvironmentAuthorizationError]),
  }),
  /** Whether this server notifies a phone when something under one of its leads needs the user. */
  Rpc.make(LEAD_THREAD_WS_METHODS.leadPushSet, {
    payload: LeadPushSetInput,
    success: Schema.Struct({
      /** Signs answers given on a notification, and nothing else. Only for a phone that asks. */
      answers: Schema.optional(Schema.Struct({ phoneId: Schema.String, key: Schema.String })),
    }),
    error: Schema.Union([LeadPushError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(LEAD_THREAD_WS_METHODS.leadPushTest, {
    payload: Schema.Struct({ token: LeadPushToken }),
    success: Schema.Struct({ problem: Schema.NullOr(LeadPushProblem) }),
    error: Schema.Union([LeadPushError, EnvironmentAuthorizationError]),
  }),
  /** Open for as long as this app may show notifications. An app without it never gets one. */
  Rpc.make(LEAD_THREAD_WS_METHODS.leadNotifyConnect, {
    /** Names the installed app, so that it is known again after a restart of the server. */
    payload: Schema.Struct({
      deviceId: Schema.String.check(Schema.isMaxLength(128)),
      /** The ids the user got to see here. What is over by now is closed. Absent from older apps. */
      showing: Schema.optional(Schema.Array(Schema.String)),
    }),
    success: LeadNotifyEvent,
    error: Schema.Union([LeadPushError, EnvironmentAuthorizationError]),
    stream: true,
  }),
  /** Which of the notifications a phone still shows are over. */
  Rpc.make(LEAD_THREAD_WS_METHODS.leadNotifyOver, {
    payload: Schema.Struct({ ids: Schema.Array(Schema.String).check(Schema.isMaxLength(100)) }),
    success: Schema.Struct({ ids: Schema.Array(Schema.String) }),
    error: Schema.Union([LeadPushError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(LEAD_THREAD_WS_METHODS.leadNotifyReply, {
    payload: LeadNotifyReply,
    success: Schema.Struct({}),
    error: EnvironmentAuthorizationError,
  }),
  /** Snoozes a question and tells the thread to carry on without the user's answer. */
  Rpc.make(LEAD_THREAD_WS_METHODS.questionSnoozeTell, {
    payload: Schema.Struct({
      threadId: ThreadId,
      requestId: RuntimeRequestId,
      until: Schema.String.check(Schema.isMaxLength(64)),
      choice: Schema.String.check(Schema.isMaxLength(64)),
    }),
    success: Schema.Struct({ requestId: RuntimeRequestId }),
    error: Schema.Union([QuestionSnoozeTellError, EnvironmentAuthorizationError]),
  }),
);

/** Spread into the server's `RPC_REQUIRED_SCOPES`. */
export const LEAD_THREAD_RPC_SCOPES = {
  [LEAD_THREAD_WS_METHODS.leadThreadMessages]: AuthOrchestrationReadScope,
  [LEAD_THREAD_WS_METHODS.leadThreadBrief]: AuthOrchestrationReadScope,
  // It gets the user's questions in place of the phone, so not with read access alone.
  [LEAD_THREAD_WS_METHODS.leadNotifyConnect]: AuthOrchestrationOperateScope,
} as const;

/** Spread into `CLIENT_GUARDED_RPC_SCOPES`, which the server's required scopes include. */
export const LEAD_THREAD_GUARDED_RPC_SCOPES = {
  [LEAD_THREAD_WS_METHODS.leadPushSet]: AuthOrchestrationOperateScope,
  [LEAD_THREAD_WS_METHODS.leadPushTest]: AuthOrchestrationOperateScope,
  [LEAD_THREAD_WS_METHODS.leadNotifyReply]: AuthOrchestrationOperateScope,
  [LEAD_THREAD_WS_METHODS.leadNotifyOver]: AuthOrchestrationOperateScope,
  [LEAD_THREAD_WS_METHODS.questionSnoozeTell]: AuthOrchestrationOperateScope,
} as const;
