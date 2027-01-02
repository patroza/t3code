import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DelegatedFrom,
} from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  formerLedByTagOf,
  isInCaptainSystem,
  isInLeadSystem,
  isLeadThread,
  isLedByTag,
  isWasLedByTag,
  ledByTag,
  LED_BY_TAG_PREFIX,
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

export const refuseCaptainForLead = (thread: OrchestrationV2AppThread): string | undefined =>
  isInLeadSystem(thread)
    ? "A lead thread or a thread under a lead cannot become a captain."
    : undefined;

export const refuseTakeoverForLead = (thread: OrchestrationV2AppThread): string | undefined =>
  isInLeadSystem(thread)
    ? "A lead thread or a thread under a lead cannot move to a captain."
    : undefined;

export const targetLeadIdOfTag = (
  command: Pick<LeadTagCommand, "tag" | "leadParent">,
): ThreadId | undefined =>
  command.leadParent?.threadId ??
  (isLedByTag(command.tag)
    ? ThreadId.make(command.tag.slice(LED_BY_TAG_PREFIX.length))
    : undefined);

export const refuseLeadTagForCaptain = (
  thread: OrchestrationV2AppThread,
  command: Pick<LeadTagCommand, "tag" | "tagged">,
  hasCaptainParent: boolean,
  targetLead?: OrchestrationV2AppThread | null,
  targetMatchesCaptain = false,
): string | undefined => {
  if (!command.tagged) return undefined;
  const isLeadAction = command.tag === LEAD_THREAD_TAG || isLedByTag(command.tag);
  if (!isLeadAction) return undefined;
  if (isInCaptainSystem(thread) || hasCaptainParent) {
    return "A captain or a thread managed by a captain cannot become a lead or join one.";
  }
  if (
    isLedByTag(command.tag) &&
    (targetMatchesCaptain || (targetLead != null && isInCaptainSystem(targetLead)))
  ) {
    return "A captain or a thread managed by a captain cannot be used as a lead.";
  }
  return undefined;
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
  if (
    command.tagged &&
    (setsLeader || command.tag === LEAD_THREAD_TAG) &&
    isInCaptainSystem(before)
  ) {
    return before;
  }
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
