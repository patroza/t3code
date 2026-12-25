/**
 * Fork: moves a lead's waiting reports when their time is up. The queue starts itself when a turn
 * or the server does; this covers an idle lead, a long answer and a hold after a failure.
 */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import { unattendedSteerAllowed } from "./CommandPolicy.ts";
import {
  ANSWER_WAIT_MS,
  groupsReports,
  IDLE_WAIT_MS,
  ignoringOpenCards,
  isReport,
  isUrgent,
  leadTurn,
  STEER_COMMAND_PREFIX,
} from "./LeadReportsFork.ts";
import { leadReportsOn } from "./LeadThreadTurnFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { delegatedDeliveryFailedBeforePrompt } from "./RestartBackgroundNote.ts";

const LIVE_OR_QUEUED = ["queued", "preparing", "starting", "running", "waiting"] as const;
/** After each failed turn in a row the queue is tried once more, then it is the user's. */
const RETRY_MS = [2, 10, 30].map((minutes) => minutes * 60_000);
const RETRIED = new Set(["provider_error", "transport_error", "unknown"]);

type Records = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "subagents"
  | "providerTurns"
  | "providerThreads"
  | "providerSessions"
  | "runtimeRequests"
  | "turnItems"
>;

type Move = {
  readonly atMs: number;
} & (
  | { readonly type: "start" }
  | {
      readonly type: "steer";
      readonly target: OrchestrationV2Run;
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
    }
  | {
      readonly type: "resume";
      readonly after: OrchestrationV2Run;
      readonly lost?: OrchestrationV2ConversationMessage | undefined;
    }
);

const started = (run: OrchestrationV2Run) =>
  run.status !== "queued" && (run.status !== "cancelled" || run.startedAt !== null);

/** What has to happen with a lead's queue next, and when. Null while an event will decide. */
function nextMove(records: Records): Move | null {
  const { runs, messages } = records;
  const messageOf = (run: OrchestrationV2Run) =>
    messages.find((message) => message.id === run.userMessageId);
  const queued = runs
    .filter((run) => run.status === "queued")
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));
  const waiting = queued.filter((run) => {
    const message = messageOf(run);
    return run.queueHeld !== true && message !== undefined && isReport(message);
  });
  const oldest = Math.min(...waiting.map((run) => DateTime.toEpochMillis(run.requestedAt)));
  const urgent = waiting.some((run) => isUrgent(messageOf(run)!, records.subagents));

  const turn = leadTurn(records);
  if (turn !== null) {
    if (waiting.length === 0 || turn.kind === "private" || turn.run.status !== "running")
      return null;
    // Writing to the user ends no answer: a lead's first message only says what it understood.
    const now = turn.kind === "reports" || urgent;
    const steers = waiting.filter((run) =>
      unattendedSteerAllowed(
        ignoringOpenCards(records),
        turn.run.id,
        records.thread.modelSelection,
        messageOf(run)!.attachments.length > 0,
      ),
    );
    return steers.length === 0
      ? null
      : { type: "steer", target: turn.run, runs: steers, atMs: now ? 0 : oldest + ANSWER_WAIT_MS };
  }
  // The user's own messages start by themselves, and the reports follow them.
  if (waiting.length > 0) {
    return { type: "start", atMs: urgent ? 0 : oldest + IDLE_WAIT_MS };
  }

  const held = queued.filter((run) => run.queueHeld === true);
  const ended = runs.filter(started).toSorted((a, b) => b.ordinal - a.ordinal);
  const last = ended[0];
  // A hold whose cause is long over, such as one from before this rule. The user's own held
  // messages are theirs to send, and a stopped lead stays stopped.
  if (last?.status === "completed" && last.completedAt !== null) {
    const onlyReports = held.every((run) => {
      const message = messageOf(run);
      return message !== undefined && isReport(message);
    });
    return held.length > 0 && onlyReports
      ? {
          type: "resume",
          after: last,
          atMs: DateTime.toEpochMillis(last.completedAt) + IDLE_WAIT_MS,
        }
      : null;
  }
  const failure = latestRootProviderFailure(last ?? null, records.turnItems);
  if (last?.status !== "failed" || last.completedAt === null) return null;
  if (failure?.class !== undefined && !RETRIED.has(failure.class)) return null;
  const sinceSuccess = ended.findIndex((run) => run.status !== "failed");
  const failures = sinceSuccess === -1 ? ended.length : sinceSuccess;
  const delay = RETRY_MS[failures - 1];
  if (delay === undefined) return null;
  // Joined reports are back in the queue by now, and so is a child's result. The report that began
  // the turn is not, when the provider never got it. A failed answer to the user is theirs to repeat.
  const own = messageOf(last);
  const lost =
    own !== undefined &&
    isReport(own) &&
    own.delegatedCompletion === undefined &&
    own.runId === last.id &&
    delegatedDeliveryFailedBeforePrompt(last, records.providerTurns)
      ? own
      : undefined;
  return lost === undefined && held.length === 0
    ? null
    : {
        type: "resume",
        after: last,
        lost,
        atMs: DateTime.toEpochMillis(last.completedAt) + delay,
      };
}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const read = Effect.fn("LeadReports.read")(function* (threadId: ThreadId) {
    const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: LIVE_OR_QUEUED,
      latestRunLimit: RETRY_MS.length + 1,
    });
    if (
      !groupsReports(thread) ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      runs.length === 0 ||
      !(
        runs.some((run) => run.status === "queued") ||
        runs.reduce((last, run) => (run.ordinal > last.ordinal ? run : last), runs[0]!).status ===
          "failed"
      )
    ) {
      return null;
    }
    const live = runs.filter((run) => run.status !== "queued");
    const latest = live.toSorted((a, b) => b.ordinal - a.ordinal).slice(0, 1);
    const records = yield* projections.getThreadRecords(
      threadId,
      [
        "messages",
        "subagents",
        "providerTurns",
        "providerThreads",
        "providerSessions",
        "runtimeRequests",
        "turnItems",
      ],
      {
        messageRunIds: runs.map((run) => run.id),
        messageRoles: ["user"],
        subagentStatuses: ["failed"],
        providerTurnAttemptIds: latest.flatMap((run) =>
          run.activeAttemptId === null ? [] : [run.activeAttemptId],
        ),
        runtimeRequestStatuses: ["pending"],
        turnItemRunIds: latest.map((run) => run.id),
        turnItemTypes: ["error"],
      },
    );
    return { ...records, runs } satisfies Records;
  });

  const act = Effect.fn("LeadReports.act")(function* (threadId: ThreadId, move: Move) {
    switch (move.type) {
      case "start":
        return yield* engine.startQueuedRuns(threadId);
      case "resume": {
        const { after, lost } = move;
        if (lost !== undefined) {
          // The same message again, first in line, as for a steer that was never read.
          yield* engine.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:lead-reports-requeue:${after.id}`),
            threadId,
            messageId: lost.id,
            steerFollowUpOfRunId: after.id,
            steerFollowUpAfterRunOrdinal: after.ordinal - 1,
            text: lost.text,
            attachments: lost.attachments,
            ...(lost.context === undefined ? {} : { context: lost.context }),
            ...(lost.notification === undefined ? {} : { notification: lost.notification }),
            ...(lost.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: lost.scheduledTaskId }),
            ...(lost.senderThreadId === undefined ? {} : { senderThreadId: lost.senderThreadId }),
            ...(lost.linkedSender === undefined ? {} : { linkedSender: lost.linkedSender }),
            createdBy: lost.createdBy,
            creationSource: lost.creationSource,
            dispatchMode: { type: "queue_after_active" },
          });
        }
        return yield* engine.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`server:lead-reports-retry:${after.id}`),
          threadId,
        });
      }
      case "steer":
        for (const run of move.runs) {
          yield* engine.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make(`${STEER_COMMAND_PREFIX}${run.id}:${move.target.id}`),
            threadId,
            queuedRunId: run.id,
            targetRunId: move.target.id,
            // Never stops, restarts or reorders anything for it.
            unattended: true,
          });
        }
    }
  });

  /** Does what is due now and says when to look again, or null to wait for an event. */
  const step = Effect.fn("LeadReports.step")(function* (threadId: ThreadId) {
    const records = yield* read(threadId);
    const move = records === null ? null : nextMove(records);
    if (move === null) return null;
    const waitMs = move.atMs - DateTime.toEpochMillis(yield* DateTime.now);
    if (waitMs > 0) return waitMs;
    // A newer event replaces this fiber, but never in the middle of a delivery.
    yield* Effect.uninterruptible(act(threadId, move));
    return null;
  });

  const follow = Effect.fn("LeadReports.follow")(
    function* (threadId: ThreadId) {
      for (let waitMs = yield* step(threadId); waitMs !== null; waitMs = yield* step(threadId)) {
        yield* Effect.sleep(Duration.millis(waitMs));
      }
    },
    (effect, threadId) =>
      effect.pipe(
        // A turn that ended or a run that started meanwhile: its own event looks again.
        Effect.catchCause((cause) =>
          Effect.logWarning("moving a lead's reports was skipped", { threadId, cause }),
        ),
      ),
  );

  const matters = (event: OrchestrationV2DomainEvent): boolean =>
    event.type === "run.created" ||
    event.type === "run.updated" ||
    (event.type === "provider-turn.updated" && event.payload.status === "running") ||
    (event.type === "runtime-request.updated" && event.payload.status !== "pending");

  const start = Effect.fn("LeadReports.start")(function* () {
    if (!leadReportsOn()) return;
    const timers = yield* FiberMap.make<ThreadId>();
    const look = (threadId: ThreadId) => FiberMap.run(timers, threadId, follow(threadId));
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        !matters(event)
          ? Effect.void
          : Effect.flatMap(projections.getThread(event.threadId), (thread) =>
              groupsReports(thread) ? look(event.threadId) : Effect.void,
            ).pipe(Effect.ignore),
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("lead reports stream failed", { cause })),
      ),
    );
    // A queue on hold gets no event at startup.
    yield* forkParked(
      projections.getShellSnapshot({ location: "active" }).pipe(
        Effect.flatMap(({ threads }) =>
          Effect.forEach(threads.filter(groupsReports), ({ id }) => look(id), { discard: true }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("looking for waiting lead reports failed", { cause }),
        ),
      ),
    );
  });

  return { start, step };
});

export const layer = Layer.effectDiscard(Effect.flatMap(make, (service) => service.start())).pipe(
  Layer.provide(ProjectionStore.layer),
);
