/**
 * Fork: a lead the user settled keeps working out of sight. Its wakes still run, and it returns
 * when it needs the user (LeadThreadReturnFork.ts). Every other thread settles as upstream has it.
 */
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { isLeadThread } from "@t3tools/shared/leadThreads";

import { leadThreadsOn } from "./LeadThreadTurnFork.ts";

type Lead = Parameters<typeof isLeadThread>[0];

/** Whether settling only hides the thread: its queue, watches and session stay. */
export const worksWhileSettled = (thread: Lead): boolean => leadThreadsOn() && isLeadThread(thread);

type Message = Pick<
  Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
  | "createdBy"
  | "scheduledTaskId"
  | "notification"
  | "delegatedCompletion"
  | "restartContinuationOfRunId"
  | "usageLimitContinuationOfRunId"
>;

/** Only the user's own message brings a settled lead back; everything else is its work going on. */
export const staysSettled = (
  thread: Lead & { readonly settledOverride: "settled" | "active" | null },
  message: Message,
): boolean =>
  thread.settledOverride === "settled" &&
  worksWhileSettled(thread) &&
  (message.createdBy !== "user" ||
    message.scheduledTaskId !== undefined ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    message.restartContinuationOfRunId !== undefined ||
    message.usageLimitContinuationOfRunId !== undefined);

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
