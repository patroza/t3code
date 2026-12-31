/** Fork: what a thread's move to another machine does to the copy here. */
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { REMOTE_QUESTION_MESSAGE_PREFIX } from "../peer/remoteQuestion.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import { reportingHere } from "./FamilyUpdateFork.ts";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

/** Why the history of a thread that moves, or has moved, may not change here. Null when it may. */
export const historyMoveBlocks = (
  { handoff }: Pick<OrchestrationV2AppThread, "handoff">,
  action: "rewinding" | "merging back",
): string | null => {
  switch (handoff?.state) {
    case "pending":
      return `Cancel the current machine move before ${action}.`;
    case "departing":
      return `This thread is moving to ${handoff.label}. Continue it there.`;
    case "departed":
      return `This thread moved to ${handoff.label}. Continue it there.`;
    default:
      return null;
  }
};

/** The runs that keep a thread from leaving. Queued ones do not when they go along. */
export const runsBlockingMove = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  handoff: OrchestrationV2ThreadHandoff | null,
): ReadonlyArray<OrchestrationV2Run> =>
  handoff?.state === "departing" && handoff.carriesQueue === true
    ? runs.filter((run) => run.status !== "queued")
    : runs;

/** A move that failed on its way gives the thread its turn back, so what waits there may start. */
export const releasesQueue = (command: {
  readonly expected: OrchestrationV2ThreadHandoff["state"] | null;
  readonly handoff: OrchestrationV2ThreadHandoff | null;
}): boolean => command.expected === "departing" && command.handoff?.state === "failed";

const QUEUE_CHANGES: ReadonlySet<string> = new Set([
  "queue.resume",
  "queued-run.start",
  "queued-run.reorder",
  "queued-run.cancel",
  "queued-run.edit",
  "queued-message.promote-to-steer",
]);

/** The queue is on its way with the thread, so a change here would do nothing there. */
export const queueMoveBlocks = <E>(
  { type }: { readonly type: string },
  thread: Effect.Effect<Pick<OrchestrationV2AppThread, "handoff">, E>,
): Effect.Effect<string | null, E> =>
  !QUEUE_CHANGES.has(type)
    ? Effect.succeed(null)
    : Effect.map(thread, ({ handoff }) =>
        handoff?.state === "departing"
          ? `This thread is moving to ${handoff.label}, and its waiting messages with it. Change them there.`
          : null,
      );

/**
 * The threads of a family that moves finish their turn and start no other until all of them are
 * quiet. The state is stored with the thread, so a restart keeps it, and its end starts the queue.
 */
export const pausesForFamilyMove = ({
  handoff,
}: Pick<OrchestrationV2AppThread, "handoff">): boolean =>
  handoff?.state === "pending" && handoff.family !== undefined;

const CUT_PREFIX = "family-move-cut:";
/** Ids of what "Stop now" sends for a turn it ends. */
export const cutIds = (runId: RunId) => ({
  message: `message:${CUT_PREFIX}${runId}`,
  note: `command:${CUT_PREFIX}note:${runId}`,
  stop: `command:${CUT_PREFIX}stop:${runId}`,
  drop: `command:${CUT_PREFIX}drop:${runId}`,
});
/** The turn a message says was cut off. */
export const cutRunOf = (messageId: string): string | undefined =>
  messageId.startsWith(`message:${CUT_PREFIX}`)
    ? messageId.slice(`message:${CUT_PREFIX}`.length)
    : undefined;
/** The word that a turn was cut off comes before all else that waits. */
export const cutFirst = (
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<OrchestrationV2Run> => {
  const cut = runs.find((run) => cutRunOf(run.userMessageId) !== undefined);
  return cut === undefined ? runs : [cut, ...runs.filter((run) => run !== cut)];
};
/**
 * The turns whose own tasks no longer report once this run is stopped. One that is cut off for a
 * move carries on, so it still needs what it asked for.
 */
export const stoppedCohorts = (
  { commandId }: { readonly commandId: string },
  run: RunId,
  wakeOf: RunId,
): ReadonlySet<RunId> => {
  const all = new Set([run, wakeOf]);
  if (commandId.startsWith(`command:${CUT_PREFIX}`)) all.delete(run);
  return all;
};

/** Tells a parent that a child asks something. */
export const isQuestionWake = (messageId: string): boolean =>
  messageId.startsWith("message:delegated-task-question:") ||
  messageId.startsWith(REMOTE_QUESTION_MESSAGE_PREFIX);

type Reads = Pick<ProjectionStoreV2Shape, "getThreadRecords">;
type ThreadId = OrchestrationV2AppThread["id"];
type Waiting = Pick<
  OrchestrationV2ConversationMessage,
  | "createdBy"
  | "creationSource"
  | "notification"
  | "delegatedCompletion"
  | "scheduledTaskId"
  | "senderThreadId"
  | "linkedSender"
> & { readonly restartContinuationOfRunId?: RunId | undefined };

const isInTurn = (reads: Reads, threadId: ThreadId) =>
  reads
    .getThreadRecords(threadId, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting"],
    })
    .pipe(
      Effect.map(({ runs }) => runs.length > 0),
      Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(false) }),
    );

const MAX_ABOVE = 32;
const isAnyAboveInTurn = Effect.fnUntraced(function* (
  reads: Reads,
  thread: OrchestrationV2AppThread,
) {
  const seen = new Set<ThreadId>([thread.id]);
  let at = thread;
  while (seen.size < MAX_ABOVE) {
    const { lineage } = yield* reportingHere(reads, at);
    const above = lineage.relationshipToParent === "subagent" ? lineage.parentThreadId : null;
    if (above === null || seen.has(above)) return false;
    if (yield* isInTurn(reads, above)) return true;
    seen.add(above);
    const records = yield* reads
      .getThreadRecords(above, [])
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    if (records === null) return false;
    at = records.thread;
  }
  return false;
});

/**
 * Whether a paused thread may still start this, as a turn the pause waits for can wait for it in
 * turn. Threads on other machines are not looked at: each machine pauses and moves its own.
 */
const mayStartPaused = Effect.fn("ThreadMoveGuard.mayStartPaused")(function* (
  reads: Reads,
  thread: OrchestrationV2AppThread,
  id: string,
  message: Waiting,
) {
  // It goes on with a turn that a restart of the server cut.
  if (message.restartContinuationOfRunId !== undefined) return true;
  const { notification } = message;
  // Its result is in the provider's session, which stays here.
  if (isBufferedProviderNotification(message) && notification?.source.kind === "subagent")
    return true;
  if (message.createdBy !== "agent" || message.scheduledTaskId !== undefined) return false;
  const isMessage = notification === undefined && message.delegatedCompletion === undefined;
  if (isMessage && message.linkedSender === undefined && message.senderThreadId !== undefined)
    return message.senderThreadId !== thread.id && (yield* isInTurn(reads, message.senderThreadId));
  if (isQuestionWake(id)) {
    const asking =
      notification?.source.kind === "delegated_task"
        ? notification.source.childThreadId
        : undefined;
    return asking !== undefined && (yield* isInTurn(reads, asking));
  }
  const isResult =
    message.delegatedCompletion !== undefined ||
    notification?.source.kind === "subagent" ||
    notification?.source.kind === "delegated_task";
  return isResult && (yield* isAnyAboveInTurn(reads, thread));
});

/** Whether a new message has to wait until the family has moved. */
export const isHeldForFamilyMove = Effect.fn("ThreadMoveGuard.isHeld")(function* (
  reads: Reads,
  thread: OrchestrationV2AppThread,
  message: Waiting & { readonly messageId: string },
) {
  if (!pausesForFamilyMove(thread)) return false;
  if (cutRunOf(message.messageId) !== undefined) return true;
  return !(yield* mayStartPaused(reads, thread, message.messageId, message));
});

/** How a held message is sent. What a running turn itself started still reports to it. */
export const modeWhileHeld = <Mode extends { readonly type: string }>(
  isHeld: boolean,
  message: Waiting & { readonly messageId: string },
  mode: Mode,
): Mode | { readonly type: "queue_after_active" } => {
  const isNews = message.notification !== undefined || message.delegatedCompletion !== undefined;
  const joins = mode.type === "steer_active" || mode.type === "restart_active";
  const waits =
    isHeld &&
    (mode.type === "start_immediately" ||
      (joins && (!isNews || cutRunOf(message.messageId) !== undefined)));
  return waits ? { type: "queue_after_active" } : mode;
};

/** The first waiting run that a paused thread may still start. */
export const nextWhilePaused = Effect.fn("ThreadMoveGuard.nextWhilePaused")(function* (
  reads: Reads,
  { thread, messages, runs }: Pick<OrchestrationV2ThreadProjection, "thread" | "messages" | "runs">,
  waiting: ReadonlyArray<OrchestrationV2Run>,
) {
  if (runs.some(isActiveRun)) return undefined;
  const messageOf = (run: OrchestrationV2Run) =>
    messages.find((message) => message.id === run.userMessageId);
  // After "Stop now" nothing starts here any more.
  if (waiting.some((run) => cutRunOf(run.userMessageId) !== undefined)) return undefined;
  for (const run of waiting) {
    const message = messageOf(run);
    if (message === undefined || run.queueHeld === true) continue;
    const { restartContinuationOfRunId } = run;
    if (
      yield* mayStartPaused(reads, thread, message.id, { ...message, restartContinuationOfRunId })
    )
      return run;
  }
  return undefined;
});

/** A one-time task waits while its thread moves: it runs there, or here if the move fails. */
export const waitsForMove = (sql: SqlClient.SqlClient) => sql`(
  CASE WHEN json_valid(schedule_json) THEN json_extract(schedule_json, '$.type') = 'once' ELSE 0 END
  AND EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS moving
    WHERE moving.thread_id = scheduled_tasks.thread_id
      AND moving.payload_json ->> '$.handoff.state' = 'departing'
  ))`;
