/** Fork: lead threads. Merged into `WsRpcGroup`. */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ThreadId, TurnItemId } from "./baseSchemas.ts";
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
  /** Messages the lead did not sort into the parts above, so they are kept in full. */
  unsorted: Schema.Array(LeadBriefQuote),
  /** Older messages of the user the lead has not read back yet. */
  unreadCount: NonNegativeInt,
});
export type LeadBrief = typeof LeadBrief.Type;

export const LEAD_THREAD_WS_METHODS = {
  leadThreadMessages: "leadThread.messages",
  leadThreadBrief: "leadThread.brief",
} as const;

export class LeadThreadMessagesError extends Schema.TaggedError<LeadThreadMessagesError>()(
  "LeadThreadMessagesError",
  { threadId: ThreadId, message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export class LeadThreadBriefError extends Schema.TaggedError<LeadThreadBriefError>()(
  "LeadThreadBriefError",
  { threadId: ThreadId, message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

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
);

/** Spread into the server's `RPC_REQUIRED_SCOPES`. */
export const LEAD_THREAD_RPC_SCOPES = {
  [LEAD_THREAD_WS_METHODS.leadThreadMessages]: AuthOrchestrationReadScope,
  [LEAD_THREAD_WS_METHODS.leadThreadBrief]: AuthOrchestrationReadScope,
} as const;
