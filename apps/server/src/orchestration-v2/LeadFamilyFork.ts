/** Fork: which threads belong to a lead, for the rules and tools only they get. */
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isLeadThread, ledByTagOf } from "@t3tools/shared/leadThreads";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { getThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

/** Whether a linked environment calls for one of its leads. Peers without the feature ignore it. */
export const SENDER_LEAD_HEADER = "t3-sender-lead";

// A linked parent's tags are out of reach, so its own calls say what it is. In memory is enough:
// the parent's server calls again whenever it follows the task or sends to the thread.
const linkedLeads = new Set<string>();
const linkedKey = (from: { readonly environmentId: string; readonly threadId: string }) =>
  `${from.environmentId}/${from.threadId}`;

export const noteLinkedSender = (
  sender: { readonly environmentId: string; readonly threadId: string },
  header: string | undefined,
): void => {
  // An older peer sends no header, which says nothing about the thread.
  if (header === "1") linkedLeads.add(linkedKey(sender));
  else if (header === "0") linkedLeads.delete(linkedKey(sender));
};

export const isLinkedLead = (thread: {
  readonly environmentId: string;
  readonly threadId: string;
}): boolean => linkedLeads.has(linkedKey(thread));

type FamilyThread = Pick<OrchestrationV2AppThread, "tags" | "lineage" | "delegatedFrom">;

/** Whether a lead shows this thread's cards. A lead under another lead shows its own as well. */
export const isLeadChild = Effect.fnUntraced(function* (
  projections: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
  thread: FamilyThread,
) {
  if (ledByTagOf(thread) !== null) return true;
  const { parentThreadId, relationshipToParent } = thread.lineage;
  if (relationshipToParent === "subagent" && parentThreadId !== null) {
    const parent = yield* getThreadWithoutLinks(projections, parentThreadId).pipe(
      Effect.orElseSucceed(() => null),
    );
    return parent !== null && isLeadThread(parent);
  }
  return thread.delegatedFrom != null && isLinkedLead(thread.delegatedFrom);
});
