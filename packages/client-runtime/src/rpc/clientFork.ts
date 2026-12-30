import type { FAMILY_MOVE_WS_METHODS } from "@t3tools/contracts/familyMoveRpc";
import type { LEAD_THREAD_WS_METHODS } from "@t3tools/contracts/leadThreadRpc";
import type { PREVIEW_AUTOMATION_HOST_WS_METHODS } from "@t3tools/contracts/previewAutomationHostRpc";

/** Streaming RPCs the fork adds to the protocol, so the unary request path leaves them out. */
export type ForkStreamRpcTag =
  | typeof PREVIEW_AUTOMATION_HOST_WS_METHODS.previewAutomationConnect
  | typeof LEAD_THREAD_WS_METHODS.leadNotifyConnect;

/** Streaming RPCs of the fork that hold state, which a client follows and joins again. */
export type ForkSubscriptionRpcTag = typeof FAMILY_MOVE_WS_METHODS.subscribe;
