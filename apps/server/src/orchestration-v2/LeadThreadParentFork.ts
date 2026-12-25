import type {
  OrchestrationV2AppThread,
  OrchestrationV2DelegatedFrom,
} from "@t3tools/contracts/orchestrationV2";
import { isLeadThread, isLedByTag, LEAD_THREAD_TAG, ledByTagOf } from "@t3tools/shared/leadThreads";
import type * as DateTime from "effect/DateTime";

interface LeadTagCommand {
  readonly tag: string;
  readonly tagged: boolean;
  readonly leadParent?: OrchestrationV2DelegatedFrom | undefined;
}

/**
 * Moves a thread under a lead or out again, keeping its id and so everything attached to it.
 * `delegatedFrom` leaves the agent's role alone, unlike a subagent lineage, but takes the thread
 * out of the list, so a child that is a lead itself gets only the tag.
 */
export function withLeadParent<Thread extends OrchestrationV2AppThread>(
  before: Thread,
  after: Thread,
  command: LeadTagCommand,
  now: DateTime.Utc,
): Thread {
  const setsLeader = isLedByTag(command.tag);
  if (!setsLeader && command.tag !== LEAD_THREAD_TAG) return after;
  const wasMoved = ledByTagOf(before) !== null && before.delegatedFrom != null;
  // A thread has one lead.
  const tags =
    setsLeader && command.tagged
      ? (after.tags ?? []).filter((tag) => !isLedByTag(tag) || tag === command.tag)
      : after.tags;
  const thread = { ...after, ...(tags === undefined ? {} : { tags }) };
  const movable =
    thread.lineage.relationshipToParent !== "subagent" &&
    // A delegate of another machine already has its real parent.
    (before.delegatedFrom == null || wasMoved);
  if (
    setsLeader &&
    command.tagged &&
    command.leadParent !== undefined &&
    command.leadParent.threadId !== thread.id &&
    movable &&
    !isLeadThread(thread)
  ) {
    return {
      ...thread,
      delegatedFrom: command.leadParent,
      // Delegates settle the moment a turn ends, but this one still has a conversation to continue.
      autoSettleDisabledAt: thread.autoSettleDisabledAt ?? now,
    };
  }
  const stays = ledByTagOf(thread) !== null && !isLeadThread(thread);
  if (!wasMoved || stays) return thread;
  const { delegatedFrom: _parent, ...released } = thread;
  return { ...released, autoSettleDisabledAt: null } as Thread;
}
