import type {
  OrchestrationV2AppThread,
  OrchestrationV2DelegatedFrom,
} from "@t3tools/contracts/orchestrationV2";
import {
  formerLedByTagOf,
  isLeadThread,
  isLedByTag,
  isWasLedByTag,
  ledByTag,
  LEAD_THREAD_TAG,
  ledByTagOf,
  PLACED_HERE_TAG,
} from "@t3tools/shared/leadThreads";
import type * as DateTime from "effect/DateTime";

import { namesTaskParent } from "./FamilyUpdateFork.ts";
import { type OldPlace, placeUnder, withOldPlace } from "./LeadOldPlaceFork.ts";

interface LeadTagCommand {
  readonly tag: string;
  readonly tagged: boolean;
  readonly leadParent?: OrchestrationV2DelegatedFrom | undefined;
  readonly leadBefore?: string | undefined;
  readonly leadSince?: DateTime.Utc | undefined;
}

/**
 * Whether the thread has a parent that rightly keeps no remote task for it: the user put it under a
 * lead, or a move left it with only the name of the parent whose task it has.
 */
export const hasForkParent = (
  thread: Pick<OrchestrationV2AppThread, "delegatedFrom" | "forkedFrom" | "lineage" | "tags">,
): boolean => (ledByTagOf(thread) ?? formerLedByTagOf(thread)) !== null || namesTaskParent(thread);

/** Keeps when the thread became a lead, which tells its hidden notes from its earlier answers. */
const withLeadSince = <Thread extends OrchestrationV2AppThread>(
  before: Thread,
  after: Thread,
  { leadSince }: LeadTagCommand,
  now: DateTime.Utc,
): Thread => {
  if (!isLeadThread(after)) return after.leadSince == null ? after : { ...after, leadSince: null };
  if (isLeadThread(before) && (before.leadSince != null || leadSince === undefined)) return after;
  return { ...after, leadSince: leadSince ?? now };
};

/**
 * Moves a thread under a lead or out again, keeping its id and so everything attached to it.
 * `delegatedFrom` leaves the agent's role alone, unlike a subagent lineage, but takes the thread
 * out of the list, so a child that is a lead itself gets only the tag.
 */
export function withLeadParent<Thread extends OrchestrationV2AppThread>(
  before: Thread,
  tagged: Thread,
  command: LeadTagCommand,
  now: DateTime.Utc,
  oldPlace: OldPlace | null = null,
): Thread {
  const setsLeader = isLedByTag(command.tag);
  // An app follows a lead that moved. What the user did with the thread meanwhile stands.
  if (
    command.leadBefore !== undefined &&
    (ledByTagOf(before) ?? formerLedByTagOf(before)) !== command.leadBefore
  )
    return before;
  const after =
    command.tag === LEAD_THREAD_TAG ? withLeadSince(before, tagged, command, now) : tagged;
  if (!setsLeader && command.tag !== LEAD_THREAD_TAG) return after;
  // A parent the tag does not name is the lead on another machine that started the thread.
  const wasMoved =
    before.delegatedFrom != null && ledByTag(before.delegatedFrom.threadId) === ledByTagOf(before);
  const keepsParent = before.delegatedFrom != null && !wasMoved;
  // A thread has one lead.
  const placed = (after.tags ?? []).filter(
    (tag) => !isWasLedByTag(tag) && (!command.tagged || !isLedByTag(tag) || tag === command.tag),
  );
  // A lost link that comes back is not a new choice of the user.
  const isRelinked = command.leadBefore === command.tag && ledByTagOf(before) === command.tag;
  const isPlacedHere =
    command.tagged &&
    !isRelinked &&
    before.linkOrigin !== undefined &&
    !placed.includes(PLACED_HERE_TAG);
  const tags = !setsLeader
    ? after.tags
    : isPlacedHere
      ? [...placed, PLACED_HERE_TAG]
      : after.tags === undefined
        ? undefined
        : placed;
  const place = placeUnder(before, command, now);
  const thread = {
    ...after,
    ...(tags === undefined ? {} : { tags }),
    ...(place === undefined ? {} : { leadPlace: place }),
  };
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
  const takesOut =
    setsLeader && !command.tagged && ledByTagOf(before) === command.tag && oldPlace !== null;
  if (takesOut && oldPlace.lead !== null) return withOldPlace(thread, oldPlace, now, keepsParent);
  if (!wasMoved || stays)
    return takesOut ? withOldPlace(thread, oldPlace, now, keepsParent) : thread;
  const { delegatedFrom: _parent, ...rest } = thread;
  const released = { ...rest, autoSettleDisabledAt: null } as Thread;
  return takesOut ? withOldPlace(released, oldPlace, now, keepsParent) : released;
}
