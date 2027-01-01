/**
 * Fork: where a thread was before the user put it under a lead, and its way back there. The place
 * is kept on the thread itself (`leadPlace`), so it moves to another machine with it.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LeadRef, LiveLead } from "@t3tools/contracts/leadPlaceFork";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2ServerCommand,
  sameThreadGroup,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import { isLeadThread, isLedByTag, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { getThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

type LeadPlace = NonNullable<OrchestrationV2AppThread["leadPlace"]>;

const MAX_LEADS = 20;

const same = (
  left: Pick<LeadRef, "environmentId" | "threadId">,
  right: Pick<LeadRef, "environmentId" | "threadId">,
) => left.environmentId === right.environmentId && left.threadId === right.threadId;

const iso = (at: DateTime.Utc | null | undefined) => (at == null ? null : DateTime.formatIso(at));
/** A place can come from another machine, so its times may be anything. */
const time = (at: string | null) =>
  at === null ? null : Option.getOrNull(Option.map(DateTime.make(at), DateTime.toUtc));

/** A copy that a fork or a subagent starts with says nothing about that thread. */
export const placeOf = (
  thread: Pick<OrchestrationV2AppThread, "id" | "leadPlace">,
): LeadPlace | undefined => (thread.leadPlace?.of === thread.id ? thread.leadPlace : undefined);

/**
 * The lead the thread's tag names, as far as the thread itself knows it. A thread that a lead on
 * another machine started keeps that one in `delegatedFrom`, whatever lead the user chose.
 */
export const chosenLead = (
  thread: Pick<OrchestrationV2AppThread, "id" | "leadPlace" | "delegatedFrom" | "tags" | "lineage">,
): LeadRef | null => {
  const tag = ledByTagOf(thread);
  return (
    [placeOf(thread)?.lead, thread.delegatedFrom].find(
      (lead) => lead != null && ledByTag(lead.threadId) === tag,
    ) ?? null
  );
};

/** The lead the thread is under now, or the parent on another machine that started it. */
const currentLead = (thread: OrchestrationV2AppThread): LeadRef | null =>
  ledByTagOf(thread) === null ? (thread.delegatedFrom ?? null) : chosenLead(thread);

/** What to remember when the thread goes under a lead. Undefined leaves what it has. */
export function placeUnder(
  before: OrchestrationV2AppThread,
  command: {
    readonly tag: string;
    readonly tagged: boolean;
    readonly leadParent?: OrchestrationV2DelegatedFrom | undefined;
    readonly leadBefore?: string | undefined;
  },
  now: DateTime.Utc,
): LeadPlace | undefined {
  const { leadParent: lead } = command;
  if (!isLedByTag(command.tag) || !command.tagged || lead === undefined) return undefined;
  if (lead.threadId === before.id) return undefined;
  const known = placeOf(before);
  // The lead itself moved, or its link came back. Neither is a new choice of the user.
  if (command.leadBefore !== undefined || ledByTagOf(before) === command.tag)
    return known === undefined ? undefined : { ...known, lead };
  const last = currentLead(before);
  const since = DateTime.formatIso(now);
  if (ledByTagOf(before) === null && last === null) {
    return {
      of: before.id,
      lead,
      since,
      leads: [],
      // One that is a lead itself keeps its row, so the user sees what changes there meanwhile.
      ...(isLeadThread(before)
        ? {}
        : {
            own: {
              group: before.group ?? null,
              pinnedAt: iso(before.pinnedAt),
              pinOrderKey: before.pinOrderKey ?? null,
              autoSettleDisabledAt: iso(before.autoSettleDisabledAt),
            },
          }),
    };
  }
  return {
    of: before.id,
    lead,
    since,
    // Each once, or going back and forth would make the way out longer each time.
    leads: [...(known?.leads ?? []), ...(last === null ? [] : [last])]
      .filter(
        (one, index, all) => !same(one, lead) && all.findLastIndex((x) => same(x, one)) === index,
      )
      .slice(-MAX_LEADS),
    ...(known?.own === undefined ? {} : { own: known.own }),
  };
}

export interface OldPlace {
  readonly place: LeadPlace;
  /** The lead it was under before, if that is still one. */
  readonly lead: LeadRef | null;
  /** Its old group as it is now, if the group still exists. */
  readonly group: ThreadGroup | null;
}

type Store = Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getShellSnapshot">;

const MAX_STEPS = 16;

/** The lead at `ref`, or where it went. Null when it is gone, or nobody can say that it is not. */
const findLead = Effect.fnUntraced(function* (
  store: Store,
  threadId: ThreadId,
  ref: LeadRef,
  seen: ReadonlyArray<LiveLead>,
) {
  let at = ref;
  for (let step = 0; step < MAX_STEPS; step++) {
    // Ids are random, so one that is here is the lead's own, whatever this machine is called.
    const thread = yield* getThreadWithoutLinks(store, at.threadId).pipe(
      Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
    );
    if (thread?.handoff?.state === "departed") {
      const { environmentId, threadId: next } = thread.handoff;
      at = { environmentId, threadId: next, title: thread.title };
      continue;
    }
    if (thread !== null)
      return thread.deletedAt === null &&
        thread.archivedAt === null &&
        isLeadThread(thread) &&
        // Two leads under each other would each hide where the other belongs.
        ledByTagOf(thread) !== ledByTag(threadId)
        ? { ...at, title: thread.title }
        : null;
    const live = seen.find((lead) => same(lead, at) || lead.was.some((place) => same(place, at)));
    return live === undefined
      ? null
      : { environmentId: live.environmentId, threadId: live.threadId, title: live.title };
  }
  return null;
});

/** What is left of the old place of a thread this command takes out of its lead. */
export const readOldPlace = Effect.fn("LeadOldPlace.read")(function* (
  store: Store,
  thread: OrchestrationV2AppThread,
  command: OrchestrationV2ServerCommand,
) {
  if (command.type !== "thread.tag.set" || command.tagged || !isLedByTag(command.tag)) return null;
  const place = placeOf(thread);
  if (place === undefined || ledByTagOf(thread) !== command.tag) return null;
  const last = place.leads.at(-1);
  const lead =
    last === undefined
      ? null
      : yield* findLead(store, thread.id, last, command.liveLeads ?? []).pipe(
          Effect.orElseSucceed(() => null),
        );
  const group = place.own?.group ?? null;
  if (lead !== null || group === null || group.id === thread.group?.id)
    return { place, lead, group: thread.group ?? null } satisfies OldPlace;
  const members = yield* store
    .getShellSnapshot({ location: "active", groupId: group.id })
    .pipe(Effect.orElseSucceed(() => ({ threads: [] })));
  return { place, lead, group: members.threads[0]?.group ?? null } satisfies OldPlace;
});

/**
 * Puts a thread that was just taken out of its lead back where it was. `keepsParent`: its
 * `delegatedFrom` is not that lead but the one on another machine that started it.
 */
export function withOldPlace<Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  { place, lead, group }: OldPlace,
  now: DateTime.Utc,
  keepsParent: boolean,
): Thread {
  const { leadPlace: _place, ...rest } = thread;
  if (lead !== null) {
    const since = DateTime.formatIso(now);
    const isStillIts = keepsParent && thread.delegatedFrom?.threadId === lead.threadId;
    return {
      ...rest,
      leadPlace: { ...place, lead, since, leads: place.leads.slice(0, -1) },
      // A thread its lead on another machine started never lost that parent, and needs no tag.
      ...(isStillIts ? {} : { tags: [...(thread.tags ?? []), ledByTag(lead.threadId)] }),
      ...(keepsParent || isLeadThread(thread) ? {} : { delegatedFrom: lead }),
    } as unknown as Thread;
  }
  const { own } = place;
  if (own === undefined || isLeadThread(thread)) return rest as Thread;
  // A pin would bring a settled or snoozed thread back, and taking it out must not wake it.
  const canPin = thread.settledOverride !== "settled" && thread.snoozedUntil == null;
  const pinnedAt = canPin ? time(own.pinnedAt) : null;
  return {
    ...rest,
    ...(sameThreadGroup(thread.group, group) ? {} : { group }),
    pinnedAt,
    pinOrderKey: pinnedAt === null ? null : own.pinOrderKey,
    autoSettleDisabledAt: time(own.autoSettleDisabledAt),
  } as unknown as Thread;
}
