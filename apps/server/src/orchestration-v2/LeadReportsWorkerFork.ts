/**
 * Fork: moves a lead's waiting reports when their time is up. The queue starts itself when a turn
 * or the server does; this covers an idle lead, a long answer and a hold after a failure.
 */
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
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
/** Enough to find the last turns behind several full groups of reports. */
const RUNS_BACK = 200;
const RETRIED = new Set(["provider_error", "transport_error", "unknown"]);
/** Most providers report a missing sign-in as any other error, so its text has to tell. */
const SIGN_IN =
  /\b(sign(ed|ing)?[ -_]?(in|out)|log(ged|ging)?[ -_]?(in|out)|401)\b|authenticat|unauthori[sz]ed|api[ _-]?key/i;

/** Whether the same turn may work a while later without the user doing anything. */
const mayPass = (failure: OrchestrationV2ProviderFailure | null | undefined): boolean =>
  failure == null ||
  (RETRIED.has(failure.class) && !SIGN_IN.test(`${failure.code ?? ""} ${failure.message}`));

const CONTINUE_PROMPT =
  "Your last turn failed before it was finished. What it was about is above and is not sent again. Continue with what is still open. A command or other action it started may have finished or may still be running, so before you repeat one that changes state, confirm it did not take effect. If nothing is open, end your turn.";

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
      /** The report that began the failed turn, which the provider never got. */
      readonly lost?: OrchestrationV2ConversationMessage | undefined;
      /** The provider got the failed turn's reports, so the lead only has to go on. */
      readonly goesOn: boolean;
      readonly holds: boolean;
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
          goesOn: false,
          holds: true,
          atMs: DateTime.toEpochMillis(last.completedAt) + IDLE_WAIT_MS,
        }
      : null;
  }
  if (last?.status !== "failed" || last.completedAt === null) return null;
  if (!mayPass(latestRootProviderFailure(last, records.turnItems))) return null;
  // The user's Stop can still end as a failure.
  if (
    records.turnItems.some(
      (item) =>
        item.type === "run_interrupt_request" &&
        item.runId === last.id &&
        item.status !== "cancelled",
    )
  ) {
    return null;
  }
  const sinceSuccess = ended.findIndex((run) => run.status !== "failed");
  const failures = sinceSuccess === -1 ? ended.length : sinceSuccess;
  const delay = RETRY_MS[failures - 1];
  if (delay === undefined) return null;
  // What the provider never got is back in the queue by now: joined reports and a child's result,
  // but not the report that began the turn. A failed answer to the user is theirs to repeat, and
  // the note before a fresh start has rules of its own.
  const reports =
    last.outputSchema === undefined
      ? messages.filter((message) => message.runId === last.id && isReport(message))
      : [];
  const unread = delegatedDeliveryFailedBeforePrompt(last, records.providerTurns);
  const lost = unread
    ? reports.find(
        ({ id, delegatedCompletion }) =>
          id === last.userMessageId && delegatedCompletion === undefined,
      )
    : undefined;
  const goesOn = !unread && reports.length > 0;
  return lost === undefined && !goesOn && held.length === 0
    ? null
    : {
        type: "resume",
        after: last,
        lost,
        goesOn,
        holds: held.length > 0,
        atMs: DateTime.toEpochMillis(last.completedAt) + delay,
      };
}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const read = Effect.fn("LeadReports.read")(function* (threadId: ThreadId) {
    const readRuns = (latestRunLimit: number) =>
      projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: LIVE_OR_QUEUED,
        latestRunLimit,
      });
    let { thread, runs } = yield* readRuns(RETRY_MS.length + 1);
    // Reports on hold, or joined to another turn, can take up all of these.
    if (groupsReports(thread) && runs.length > RETRY_MS.length) {
      const ran = runs.filter(started);
      if (ran.length <= RETRY_MS.length && ran.every((run) => run.status === "failed")) {
        ({ thread, runs } = yield* readRuns(RUNS_BACK));
      }
    }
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
        turnItemTypes: ["error", "run_interrupt_request"],
      },
    );
    return { ...records, runs } satisfies Records;
  });

  const act = Effect.fn("LeadReports.act")(function* (threadId: ThreadId, move: Move) {
    switch (move.type) {
      case "start":
        return yield* engine.startQueuedRuns(threadId);
      case "resume": {
        const { after, lost, goesOn, holds } = move;
        if (goesOn) {
          // Starts at once. Reports on hold are released behind it and reach the same turn.
          yield* engine.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:lead-reports-continue:${after.id}`),
            threadId,
            messageId: MessageId.make(`lead-continue:${after.id}`),
            text: CONTINUE_PROMPT,
            attachments: [],
            notification: {
              source: { kind: "system" },
              // Urgent for `isUrgent`, or it would wait for reports to come.
              outcome: "failed",
              summary: "The last turn failed, so the lead goes on with it",
            },
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
          });
          if (!holds) return;
        }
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
