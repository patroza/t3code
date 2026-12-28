/**
 * Fork: a lead the user settled keeps working out of sight. Its wakes still run, and it returns
 * when it needs the user (LeadThreadReturnFork.ts). Every other thread settles as upstream has it.
 */
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { isLeadThread } from "@t3tools/shared/leadThreads";
import { isSnoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import * as Effect from "effect/Effect";

import { leadThreadsOn } from "./LeadThreadTurnFork.ts";

type Lead = Parameters<typeof isLeadThread>[0];

/** Whether settling only hides the thread: its queue, watches and session stay. */
export const worksWhileSettled = (thread: Lead): boolean => leadThreadsOn() && isLeadThread(thread);

type Message = Pick<
  Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
  | "messageId"
  | "createdBy"
  | "scheduledTaskId"
  | "notification"
  | "delegatedCompletion"
  | "restartContinuationOfRunId"
  | "usageLimitContinuationOfRunId"
>;

/**
 * Only the user's own message changes where a lead stands: it brings a settled one back, and ends
 * the lead's own wish to stay open. Everything else is its work going on. Reports arrive every
 * minute, and each change writes the lead's whole record with all its pull requests.
 */
export const staysSettled = (
  thread: Lead & { readonly settledOverride: "settled" | "active" | null },
  message: Message,
): boolean =>
  thread.settledOverride !== null &&
  worksWhileSettled(thread) &&
  (message.createdBy !== "user" ||
    isSnoozeTellMessageId(message.messageId) ||
    message.scheduledTaskId !== undefined ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    message.restartContinuationOfRunId !== undefined ||
    message.usageLimitContinuationOfRunId !== undefined);

// Settle and archive requests that wait for a turn to end. They live as long as the server does.
const closing = new Map<string, number>();

/** ThreadManagementService.ts's hook: notes the thread while such a request waits. */
export const notesClosing =
  <Input extends { readonly threadId: string }, A, E, R>(
    closeAfterRun: (input: Input) => Effect.Effect<A, E, R>,
  ) =>
  (input: Input): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => closing.set(input.threadId, (closing.get(input.threadId) ?? 0) + 1)),
      () => closeAfterRun(input),
      () =>
        Effect.sync(() => {
          const left = (closing.get(input.threadId) ?? 1) - 1;
          if (left > 0) closing.set(input.threadId, left);
          else closing.delete(input.threadId);
        }),
    );

/**
 * A lead asks to stay open after most wakes, mostly while it is. That only has a meaning while a
 * request to close it waits, because the event cancels it.
 */
export const isAlreadyOpen = (
  thread: Lead & { readonly id: string; readonly settledOverride: string | null },
  command: { readonly type: string },
): boolean =>
  command.type === "thread.unsettle" &&
  thread.settledOverride === "active" &&
  worksWhileSettled(thread) &&
  !closing.has(thread.id);

/** Commands of a lead that can change nothing. For every other thread they always write. */
export const mayChangeNothing = (command: { readonly type: string }): boolean =>
  command.type === "thread.unsettle" || command.type === "notification.delivery.accept";

interface WorktreeThread extends Lead {
  readonly id: string;
  readonly settledOverride: string | null;
  readonly lineage: Lead["lineage"] & { readonly parentThreadId: string | null };
}

/** A settled lead's thread still works in the shared worktree, so its settle script has to wait. */
export const leadThreadUsesWorktree = (
  other: WorktreeThread,
  threads: ReadonlyArray<WorktreeThread>,
): boolean =>
  other.settledOverride !== "settled" &&
  threads.some((lead) => lead.id === other.lineage.parentThreadId && worksWhileSettled(lead));
