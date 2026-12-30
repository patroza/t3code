/**
 * Fork: the server's part of a question the user put away (shared/src/questionSnooze.ts). It says
 * when one is due again and takes off what a question that is over leaves behind. What agents and
 * the engine see of the question never changes.
 */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { isSnoozeTag, snoozeEnds, staleSnoozeTags } from "@t3tools/shared/questionSnooze";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { OrchestratorV2 } from "./Orchestrator.ts";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { getRecordsWithoutLinks } from "./ThreadWithoutLinksFork.ts";

/** A machine that slept, or whose clock was set, is noticed within this time. */
const LONGEST_SLEEP_MS = 30_000;

/**
 * Calls `onDue` with each question that is due again, those that came due while the server was off
 * included. After a restart it repeats itself, so `onDue` has to know what it did already.
 */
export const makeSnoozeClock = <E, R>(
  projections: Pick<ProjectionStoreV2["Service"], "getShellSnapshot">,
  onDue: (threadId: ThreadId, untilMs: number) => Effect.Effect<unknown, E, R>,
) => {
  /** As the thread's tags say it. A time stays among them after it has come. */
  const ends = new Map<ThreadId, ReadonlyArray<number>>();
  /** Up to when each thread was looked at. What came due since is still to be said. */
  const saidUntil = new Map<ThreadId, number>();
  const put = (threadId: ThreadId, times: ReadonlyArray<number>) => {
    if (times.length > 0) {
      ends.set(threadId, times);
      return;
    }
    ends.delete(threadId);
    saidUntil.delete(threadId);
  };
  /** Whether the threads from before this start are in. Until then the next look reads them. */
  let isRead = false;
  const readAll = projections.getShellSnapshot({ location: "active" }).pipe(
    Effect.map(({ threads }) => {
      for (const thread of threads) if (!ends.has(thread.id)) put(thread.id, snoozeEnds(thread));
      isRead = true;
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("reading the snoozed questions failed", { cause }),
    ),
  );
  return {
    note: (event: OrchestrationV2DomainEvent) =>
      Effect.sync(() => {
        // A thread that moved here arrives with its tags.
        if (event.type === "thread.tags-updated" || event.type === "thread.created")
          put(event.threadId, snoozeEnds(event.payload));
      }),
    run: Effect.gen(function* () {
      for (;;) {
        if (!isRead) yield* readAll;
        const now = yield* Clock.currentTimeMillis;
        for (const [threadId, times] of ends) {
          const said = saidUntil.get(threadId) ?? Number.NEGATIVE_INFINITY;
          const due = times.filter((until) => until > said && until <= now);
          if (due.length === 0) continue;
          yield* onDue(threadId, Math.max(...due));
          saidUntil.set(threadId, now);
        }
        const next = Math.min(...[...ends.values()].flat().filter((until) => until > now));
        yield* Effect.sleep(Math.min(LONGEST_SLEEP_MS, next - now));
      }
    }),
  };
};

/** A snooze goes with its question, however that ended, and with the choice of another time. */
export const dropStaleSnoozes = Effect.fn("QuestionSnooze.dropStale")(function* (
  engine: Pick<OrchestratorV2["Service"], "dispatch">,
  projections: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
  event: OrchestrationV2DomainEvent,
) {
  const mayLeaveOne =
    event.type === "thread.tags-updated"
      ? (event.payload.tags ?? []).some(isSnoozeTag)
      : event.type === "runtime-request.updated" && event.payload.status !== "pending";
  if (!mayLeaveOne) return;
  const { threadId } = event;
  const { thread, runtimeRequests } = yield* getRecordsWithoutLinks(
    projections,
    threadId,
    ["runtimeRequests"],
    { runtimeRequestStatuses: ["pending"] },
  );
  const stale = staleSnoozeTags(
    thread,
    runtimeRequests.map(({ id }) => id),
  );
  for (const tag of stale) {
    yield* engine.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`server:snooze-over:${event.id}:${tag}`),
      threadId,
      tag,
      tagged: false,
    });
  }
});
