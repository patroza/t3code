import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { isLeadThread } from "@t3tools/shared/leadThreads";

import { leadThreadsOn } from "../orchestration-v2/LeadThreadTurnFork.ts";

/**
 * Fork: a lead's threads show in its own list and not in the sidebar, so a group made for them
 * would hold only the lead. One the user put it in still takes the new thread.
 */
export const isUngroupedLead = (
  parent: Pick<OrchestrationV2ThreadShell, "group" | "tags" | "lineage">,
): boolean => !parent.group && leadThreadsOn() && isLeadThread(parent);
