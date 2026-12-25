import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { awaySinceOf, awayTag, isAwayTag, isLeadThread } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { leadThreadsEnabled } from "./LeadThreadTurnFork.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

export const LEAD_AWAY_MS = 3 * 60 * 60_000;
// Longer than a client holds back the visits of someone who is watching (VISIT_DISPATCH_THROTTLE_MS).
const WATCHED_MS = 2 * 60_000;

/**
 * The lead's tags once this visit ends an absence with news in it, or null to leave them alone.
 * Runs before the visit overwrites when the user was last here. An offer the user neither used nor
 * dismissed keeps its earlier moment, because they never caught up from there.
 */
export const leadAwayTags = Effect.fn("LeadCatchUp.leadAwayTags")(
  function* (
    store: Pick<ProjectionStoreV2Shape, "getThreadShell" | "listActiveThreads">,
    thread: OrchestrationV2AppThread,
    opened: boolean,
    now: DateTime.Utc,
  ) {
    const nowMs = DateTime.toEpochMillis(now);
    const visitedMs = Math.max(
      thread.lastVisitedAt === null ? 0 : DateTime.toEpochMillis(thread.lastVisitedAt),
      thread.opens?.openedAt ?? 0,
    );
    if (!isLeadThread(thread) || visitedMs === 0 || nowMs - visitedMs < LEAD_AWAY_MS) return null;
    if (!(yield* leadThreadsEnabled)) return null;

    const authoredAt = (yield* store.getThreadShell(thread.id))?.latestUserAuthoredMessageAt;
    const authoredMs = authoredAt == null ? 0 : DateTime.toEpochMillis(authoredAt);
    const since = Math.max(visitedMs, authoredMs);
    if (nowMs - since < LEAD_AWAY_MS) return null;
    const offered = awaySinceOf(thread);
    if (offered !== null && authoredMs <= offered) return null;

    // Someone who kept the lead open sees news as it lands, so only older news was missed.
    const until = opened ? nowMs : nowMs - WATCHED_MS;
    const missedNews = (yield* store.listActiveThreads()).some((entry) => {
      const updatedMs = DateTime.toEpochMillis(entry.updatedAt);
      return (
        updatedMs > since &&
        updatedMs <= until &&
        (entry.id === thread.id ||
          entry.lineage.parentThreadId === thread.id ||
          entry.delegatedFrom?.threadId === thread.id)
      );
    });
    if (!missedNews) return null;
    return [...(thread.tags ?? []).filter((tag) => !isAwayTag(tag)), awayTag(since)];
  },
  // The offer is a courtesy: failing to work it out must not fail the visit.
  Effect.catch((cause) =>
    Effect.logWarning("Could not record an absence from a lead thread", { cause }).pipe(
      Effect.as(null),
    ),
  ),
);
