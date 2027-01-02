/** Fork: what a thread needs from the user. The apps' lists and the phone notification both ask this. */
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

import { requestOutlivesRun } from "./agentAwareness.ts";
import { backgroundWorkNeedsUserAction } from "./orchestrationV2PendingBackgroundWork.ts";

/** "action" is a wait only the user can end that has no card, such as a sign-in in a browser. */
export type LeadAskKind = "question" | "approval" | "action";

const isAtWork = ({ activityRunStatus, status }: OrchestrationV2ThreadShell) =>
  activityRunStatus != null || status === "running" || status === "waiting";

/** What a thread needs from the user, from its list row alone. */
export function leadAskKind(thread: OrchestrationV2ThreadShell): LeadAskKind | null {
  if (isProviderNativeSubagentThread(thread)) return null;
  const request = thread.pendingRuntimeRequest;
  if (
    request !== null &&
    request.kind !== "auth_refresh" &&
    (isAtWork(thread) ||
      thread.activeRunId !== null ||
      requestOutlivesRun(thread) ||
      thread.lineage.sideChat === true ||
      // Asked without waiting, or left over from a restart: the turn is over, the question is not.
      request.blocking === false)
  ) {
    return request.kind === "user_input" ? "question" : "approval";
  }
  return backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []) ? "action" : null;
}
