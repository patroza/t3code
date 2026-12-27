import * as Duration from "effect/Duration";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  type AcpToolCallState,
  mergeToolCallState,
  parseSessionUpdateEvent,
} from "./runtimeModel.ts";

/**
 * Whether wake output that no follow-up run is coming for shows work that may still run. The agent
 * may never report the end of that work (its quota ran out, or a turn took the report), so each
 * kind counts only until the agent has been silent for its limit.
 */
export function heldWakeHasWork(input: {
  readonly buffer: ReadonlyArray<EffectAcpSchema.SessionNotification>;
  readonly quietMillis: number;
  readonly replyQuietLimit: Duration.Input;
  readonly toolQuietLimit: Duration.Input;
  /** Takes the tool's merged state: a completed launch can mean that its subagent now runs. */
  readonly isToolOpen: (tool: AcpToolCallState) => boolean;
}): boolean {
  const last = input.buffer.at(-1);
  if (last === undefined) return false;
  // A closing usage report ends a reply; agents that send none wait out the limit.
  if (
    last.update.sessionUpdate !== "usage_update" &&
    input.quietMillis < Duration.toMillis(input.replyQuietLimit)
  ) {
    return true;
  }
  if (input.quietMillis >= Duration.toMillis(input.toolQuietLimit)) return false;
  const tools = new Map<string, AcpToolCallState>();
  for (const notification of input.buffer) {
    for (const event of parseSessionUpdateEvent(notification).events) {
      if (event._tag !== "ToolCallUpdated") continue;
      const { toolCall } = event;
      tools.set(toolCall.toolCallId, mergeToolCallState(tools.get(toolCall.toolCallId), toolCall));
    }
  }
  return [...tools.values()].some(input.isToolOpen);
}
