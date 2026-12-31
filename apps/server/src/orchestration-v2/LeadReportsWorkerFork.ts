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
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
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
  neverRead,
  STEER_COMMAND_PREFIX,
  answersTask,
} from "./LeadReportsFork.ts";
import { leadReportsOn } from "./LeadThreadTurnFork.ts";
import { restartHoldBlocksSteer, restartHoldDelaysReports } from "./RestartQueueReleaseFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  getRecordsWithoutLinks,
  getThreadWithoutLinks,
  type ThreadWithoutLinks,
} from "./ThreadWithoutLinksFork.ts";

const LIVE_OR_QUEUED = ["queued", "preparing", "starting", "running", "waiting"] as const;
/** After each failed turn in a row the queue is tried once more, then it is the user's. */
const RETRY_MS = [2, 10, 30].map((minutes) => minutes * 60_000);
/** Enough to find the last turns behind several full groups of reports. */
const RUNS_BACK = 200;
/** How many of the last turns are looked at for a report the provider never got. */
const RUNS_AT_ONCE = RETRY_MS.length + 1;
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
  | "runs"
  | "messages"
  | "subagents"
  | "providerTurns"
  | "providerThreads"
  | "providerSessions"
  | "runtimeRequests"
  | "turnItems"
> & { readonly thread: ThreadWithoutLinks };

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
      /** The provider got the failed turn's reports, so the lead only has to go on. */
      readonly goesOn: boolean;
      readonly queued: boolean;
    }
);

const started = (run: OrchestrationV2Run) =>
  run.status !== "queued" && (run.status !== "cancelled" || run.startedAt !== null);

/** Taken out of the queue by a person, by a Stop, or because its message joined another turn. */
const neverStarted = (run: OrchestrationV2Run) =>
  run.status === "cancelled" && run.startedAt === null;

interface Unread {
  readonly run: OrchestrationV2Run;
  readonly message: OrchestrationV2ConversationMessage;
}

const wasStopped = (run: OrchestrationV2Run, turnItems: Records["turnItems"]): boolean =>
  turnItems.some(
    (item) =>
      item.type === "run_interrupt_request" && item.runId === run.id && item.status !== "cancelled",
  );

/**
 * The reports of turns the provider never got. T3 Code queues steers it knows to be unread again.
 * The turn's first message, and reports in a prompt that was taken and then dropped, would be gone,
 * and so would children's results that a Stop took out of the queue.
 */
const unreadReports = (records: Records): ReadonlyArray<Unread> => {
  const runs = records.runs.toSorted((a, b) => a.ordinal - b.ordinal);
  const ran = runs.filter(started).slice(-RUNS_AT_ONCE);
  const stopped = ran.at(-1);
  const waited = runs.filter(
    (run) =>
      neverStarted(run) &&
      stopped !== undefined &&
      run.ordinal > stopped.ordinal &&
      records.messages.some(
        ({ id, runId, delegatedCompletion }) =>
          id === run.userMessageId && runId === run.id && delegatedCompletion !== undefined,
      ),
  );
  return ran
    .filter(
      (run) =>
        // A turn cut off by a restart is cancelled too, but T3 Code continues that one.
        (run.status === "failed" ||
          ((run.status === "cancelled" || run.status === "interrupted") &&
            wasStopped(run, records.turnItems))) &&
        neverRead(run, records.providerTurns) &&
        // The note before a fresh start has rules of its own.
        run.outputSchema === undefined &&
        run.freshContext !== true,
    )
    .concat(waited)
    .flatMap((run) =>
      records.messages
        .filter((message) => message.runId === run.id && isReport(message))
        .toSorted(
          (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
        )
        .map((message) => ({ run, message })),
    );
};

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
    if (
      waiting.length === 0 ||
      turn.kind === "private" ||
      turn.run.status !== "running" ||
      restartHoldBlocksSteer(runs, records.turnItems)
    )
      return null;
    // Writing to the user ends no answer: a lead's first message only says what it understood.
    const now = turn.kind === "reports" || urgent;
    const steers = waiting.filter(
      (run) =>
        !answersTask(run) &&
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
  const held = queued.filter((run) => run.queueHeld === true);
  if (restartHoldDelaysReports(runs, messages, records.turnItems)) return null;
  const ended = runs.filter(started).toSorted((a, b) => b.ordinal - a.ordinal);
  const last = ended[0];
  const retry =
    last?.status === "failed" ? retryAfter(last, ended, queued.length > 0, records) : null;
  if (retry !== null) return retry;
  // Reports the failed turn left behind had their tries. A newer one gets its own, with them.
  const failedAt =
    last?.status === "failed" && last.completedAt !== null
      ? DateTime.toEpochMillis(last.completedAt)
      : null;
  const untried =
    failedAt === null
      ? waiting
      : waiting.filter((run) => DateTime.toEpochMillis(messageOf(run)!.createdAt) > failedAt);
  // The user's own messages start by themselves, and the reports follow them.
  if (untried.length > 0) {
    const first = Math.min(...untried.map((run) => DateTime.toEpochMillis(run.requestedAt)));
    return { type: "start", atMs: urgent ? 0 : first + IDLE_WAIT_MS };
  }
  // A hold whose cause is long over, such as one from before this rule. The user's own held
  // messages are theirs to send, and a stopped lead stays stopped.
  if (last?.status !== "completed" || last.completedAt === null) return null;
  const onlyReports = held.every((run) => {
    const message = messageOf(run);
    return message !== undefined && isReport(message);
  });
  return held.length > 0 && onlyReports
    ? {
        type: "resume",
        after: last,
        goesOn: false,
        queued: true,
        atMs: DateTime.toEpochMillis(last.completedAt) + IDLE_WAIT_MS,
      }
    : null;
}

/** The next try after a failed turn, or null when there is nothing to try or no try left. */
function retryAfter(
  last: OrchestrationV2Run,
  ended: ReadonlyArray<OrchestrationV2Run>,
  queued: boolean,
  { messages, providerTurns, turnItems }: Records,
): Move | null {
  if (last.completedAt === null) return null;
  if (!mayPass(latestRootProviderFailure(last, turnItems))) return null;
  // The user's Stop can still end as a failure.
  if (wasStopped(last, turnItems)) return null;
  const sinceSuccess = ended.findIndex((run) => run.status !== "failed");
  const delay = RETRY_MS[(sinceSuccess === -1 ? ended.length : sinceSuccess) - 1];
  if (delay === undefined) return null;
  // A failed answer to the user is theirs to repeat, and the note before a fresh start has rules
  // of its own.
  const goesOn =
    last.outputSchema === undefined &&
    !neverRead(last, providerTurns) &&
    messages.some((message) => message.runId === last.id && isReport(message));
  return goesOn || queued
    ? {
        type: "resume",
        after: last,
        goesOn,
        queued,
        atMs: DateTime.toEpochMillis(last.completedAt) + delay,
      }
    : null;
}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const read = Effect.fn("LeadReports.read")(function* (threadId: ThreadId) {
    const readRuns = (latestRunLimit: number) =>
      getRecordsWithoutLinks(projections, threadId, ["runs"], {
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
        runs.some((run) => run.status !== "completed")
      )
    ) {
      return null;
    }
    // Runs that joined another turn are newer than that turn, but never ran.
    const latest = runs
      .filter(started)
      .toSorted((a, b) => b.ordinal - a.ordinal)
      .slice(0, RUNS_AT_ONCE);
    const records = yield* getRecordsWithoutLinks(
      projections,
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

  /**
   * T3 Code tries a child's result that began a turn twice more, then calls it delivered, and a
   * Stop ends its delivery. A lead gets the result as an ordinary report then.
   */
  const withoutOwnDelivery = Effect.fn("LeadReports.withoutOwnDelivery")(function* (
    threadId: ThreadId,
    records: Records,
    { run, message }: Unread,
  ) {
    const { messages } = records;
    const result = message.delegatedCompletion;
    if (result === undefined) return [{ run, message }];
    const { runs, subagents } = yield* getRecordsWithoutLinks(
      projections,
      threadId,
      ["runs", "subagents"],
      { runIds: [result.parentRunId], subagentRunIds: [result.parentRunId] },
    );
    const cohort = runs.find(({ id }) => id === result.parentRunId)?.delegatedCompletion;
    // A person who took the result out of the queue themselves disposed of it.
    const stopped = neverStarted(run)
      ? cohort?.disposition === "stopped"
      : wasStopped(run, records.turnItems);
    if (cohort?.disposition === "open" && cohort.delivery?.messageId === message.id) {
      return message.id === run.userMessageId ? [] : [{ run, message }];
    }
    // Each new try is a new message, so an older one may be all that is left of a try.
    const later = messages.filter(({ runId }) =>
      records.runs.some(({ id, ordinal }) => id === runId && ordinal > run.ordinal),
    );
    const lost = subagents.filter(
      ({ id, childThreadId, completionDelivery }) =>
        result.taskIds.includes(id) &&
        (completionDelivery?.state === "delivered" ||
          (stopped && completionDelivery?.state === "disposed")) &&
        !later.some(
          ({ delegatedCompletion, text }) =>
            delegatedCompletion?.taskIds.includes(id) === true ||
            // An ordinary report by now. Its text names the child and the end of the task's id.
            text.includes(`${childThreadId} (…${id.slice(-4)})`),
        ),
    );
    if (lost.length === 0) return [];
    const { delegatedCompletion: _, ...report } = message;
    return [{ run, message: report }];
  });

  /** The same message again, first in line, as for a steer that was never read. */
  const queueAgain = Effect.fn("LeadReports.queueAgain")(function* (
    threadId: ThreadId,
    { run, message }: Unread,
  ) {
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:lead-reports-requeue:${run.id}:${message.id}`),
      threadId,
      messageId: message.id,
      steerFollowUpOfRunId: run.id,
      steerFollowUpAfterRunOrdinal: run.ordinal - 1,
      text: message.text,
      attachments: message.attachments,
      ...(message.context === undefined ? {} : { context: message.context }),
      ...(message.delegatedCompletion === undefined
        ? {}
        : { delegatedCompletion: message.delegatedCompletion }),
      ...(message.notification === undefined ? {} : { notification: message.notification }),
      ...(message.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: message.scheduledTaskId }),
      ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
      ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
      createdBy: message.createdBy,
      creationSource: message.creationSource,
      dispatchMode: { type: "queue_after_active" },
    });
  });

  const act = Effect.fn("LeadReports.act")(function* (threadId: ThreadId, move: Move) {
    switch (move.type) {
      case "start":
        return yield* engine.startQueuedRuns(threadId);
      case "resume": {
        const { after, goesOn, queued } = move;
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
          if (!queued) return;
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
    let records = yield* read(threadId);
    const found = records;
    const unread = found === null ? [] : unreadReports(found);
    if (found !== null && unread.length > 0) {
      yield* Effect.forEach(
        unread,
        (report) =>
          withoutOwnDelivery(threadId, found, report).pipe(
            Effect.flatMap(Effect.forEach((again) => queueAgain(threadId, again))),
            // One that is refused must not keep the others from the lead.
            Effect.catchCause((cause) =>
              Effect.logWarning("queueing an unread report again failed", { threadId, cause }),
            ),
          ),
        { discard: true },
      ).pipe(Effect.uninterruptible);
      records = yield* read(threadId);
    }
    const move = records === null ? null : nextMove(records);
    if (move === null) return null;
    const waitMs = move.atMs - DateTime.toEpochMillis(yield* DateTime.now);
    if (waitMs > 0) return waitMs;
    const last = move.type === "start" ? latestExecutedRun(records!.runs) : null;
    if (last !== null && (yield* engine.restartContinuationPending(last))) {
      // It may come to nothing, which no event tells.
      yield* engine.awaitRestartContinuation(last);
      return 0;
    }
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
          : Effect.flatMap(getThreadWithoutLinks(projections, event.threadId), (thread) =>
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
