/** Fork: what a guest of a shared thread must not learn of the user's other threads. */
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import { isLeadNote } from "../orchestration-v2/LeadHeardFork.ts";

/** False for what the user wrote to another thread, which a lead's history has as a notice. */
export const isForGuests = (item: OrchestrationV2TurnItem): boolean => !isLeadNote(item);

export const isEventForGuests = (event: OrchestrationV2DomainEvent): boolean =>
  event.type !== "turn-item.updated" || isForGuests(event.payload);

/** Without the titles of the leads and the group the thread was in before. */
export const withoutLeadPlace = <Thread extends object>(thread: Thread): Thread => {
  if (!("leadPlace" in thread)) return thread;
  const { leadPlace: _place, ...rest } = thread;
  return rest as Thread;
};
