import type * as EffectAcpSchema from "effect-acp/compat";

type Notification = EffectAcpSchema.SessionNotification;

/**
 * Wake output whose follow-up run ended before it started. It stays buffered for the next
 * follow-up, but it is output waiting to be shown, not work, so it must not hold the session.
 */
export function makeHeldWake(reportsEnd: (notification: Notification) => boolean) {
  const held = new WeakSet<Notification>();
  return {
    hold: (buffer: ReadonlyArray<Notification>) => {
      for (const notification of buffer) held.add(notification);
    },
    /** Whether an unshown wake is in the buffer; the turn that completes next offers it again. */
    isWaiting: (buffer: ReadonlyArray<Notification>) =>
      buffer.some((notification) => held.has(notification) && reportsEnd(notification)),
    /** Whether the buffer shows work that may still run: newer output, or a held tool with no end. */
    hasWork: (buffer: ReadonlyArray<Notification>) => {
      const openTools = new Set<string>();
      for (const notification of buffer) {
        const { update } = notification;
        if (!held.has(notification)) {
          // A reply's closing usage report can arrive after its follow-up run was interrupted.
          if (update.sessionUpdate === "usage_update") continue;
          return true;
        }
        if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
          continue;
        if (reportsEnd(notification)) openTools.delete(update.toolCallId);
        else if (update.sessionUpdate === "tool_call" || update.status != null)
          openTools.add(update.toolCallId);
      }
      return openTools.size > 0;
    },
  };
}
