/** Fork: lead threads. Merged into `WsRpcGroup`. */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "./auth.ts";
import { ThreadId, TurnItemId } from "./baseSchemas.ts";
import { OrchestrationV2ProjectedTurnItem } from "./orchestrationV2.ts";

export const LEAD_THREAD_WS_METHODS = {
  leadThreadMessages: "leadThread.messages",
} as const;

export class LeadThreadMessagesError extends Schema.TaggedError<LeadThreadMessagesError>()(
  "LeadThreadMessagesError",
  { threadId: ThreadId, message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export const LeadThreadRpcGroup = RpcGroup.make(
  /** The last messages to and from the user before an item, oldest first. A bounded number. */
  Rpc.make(LEAD_THREAD_WS_METHODS.leadThreadMessages, {
    payload: Schema.Struct({ threadId: ThreadId, beforeItemId: TurnItemId }),
    success: Schema.Array(OrchestrationV2ProjectedTurnItem),
    error: Schema.Union([LeadThreadMessagesError, EnvironmentAuthorizationError]),
  }),
);

/** Spread into the server's `RPC_REQUIRED_SCOPES`. */
export const LEAD_THREAD_RPC_SCOPES = {
  [LEAD_THREAD_WS_METHODS.leadThreadMessages]: AuthOrchestrationReadScope,
} as const;
