/**
 * Fork: how reports, all messages not from the user, reach a lead. They wait in the thread's queue.
 * When a turn starts, the others join its prompt as steers do: unread ones are queued again.
 */
import { MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { notificationTurnItem } from "@t3tools/provider-core/server/notification";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { isLeadThread } from "@t3tools/shared/leadThreads";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { unattendedSteerAllowed } from "./CommandPolicy.ts";
import { leadReportsOn } from "./LeadThreadTurnFork.ts";
import { restartHoldBlocksSteer, restartHoldDelaysReports } from "./RestartQueueReleaseFork.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { delegatedDeliveryFailedBeforePrompt } from "./RestartBackgroundNote.ts";
import { cutFirst, cutRunOf } from "./ThreadMoveGuardFork.ts";
import { getRecordsWithoutLinks } from "./ThreadWithoutLinksFork.ts";

type Lead = Parameters<typeof isLeadThread>[0];
type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
type EventWithoutId = Omit<OrchestrationV2DomainEvent, "id">;

export const IDLE_WAIT_MS = 2 * 60_000;
export const ANSWER_WAIT_MS = 5 * 60_000;
export const LONG_HOLD_NOTIFY_MS = 10 * 60_000;
export const QUOTA_HOLD_MESSAGE_PREFIX = "message:delegated-quota-hold:";
const QUOTA_HOLD_TURN_ITEM_PREFIX = IdAllocator.derive.userTurnItem({
  messageId: MessageId.make(QUOTA_HOLD_MESSAGE_PREFIX),
});

/** Recognises a quota-hold wake message/command or its notification turn item without matching other subagent updates. */
const isQuotaHoldWake = (
  candidate:
    | (Pick<OrchestrationV2ConversationMessage, "notification"> & {
        readonly id?: string;
        readonly messageId?: string;
      })
    | Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>,
): boolean => {
  if ("source" in candidate) {
    return (
      candidate.source.kind === "subagent" &&
      candidate.outcome === "updated" &&
      candidate.id.startsWith(QUOTA_HOLD_TURN_ITEM_PREFIX)
    );
  }
  const id = candidate.messageId ?? candidate.id ?? "";
  return (
    candidate.notification?.source.kind === "subagent" &&
    candidate.notification.outcome === "updated" &&
    id.startsWith(QUOTA_HOLD_MESSAGE_PREFIX)
  );
};

/** True when a quota-hold wake's wait has already ended so a restart must not requeue it. */
export const isStaleQuotaHoldWake = Effect.fn("LeadReportsFork.isStaleQuotaHoldWake")(function* (
  projections: Pick<ProjectionStoreV2Shape, "getRun" | "getThreadRecords">,
  parentThreadId: ThreadId,
  messageId: MessageId,
  notification: OrchestrationV2ConversationMessage["notification"],
) {
  if (!isQuotaHoldWake({ messageId, notification })) return false;
  const prefix = `${QUOTA_HOLD_MESSAGE_PREFIX}${parentThreadId}:`;
  if (!messageId.startsWith(prefix)) return false;
  const runKey = messageId.slice(prefix.length);
  const childThreadId =
    notification?.source.kind === "subagent" ? notification.source.childThreadId : undefined;
  if (childThreadId !== undefined) {
    const childRun = yield* projections
      .getRun(childThreadId, RunId.make(runKey))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (childRun === undefined) return false;
    if (childRun.status !== "starting" || childRun.quotaHold === undefined) {
      return true;
    }
    if (childRun.quotaHold.resetAt === null) return false;
    const resetMs = Date.parse(childRun.quotaHold.resetAt);
    const now = yield* Clock.currentTimeMillis;
    return !Number.isFinite(resetMs) || resetMs - now <= LONG_HOLD_NOTIFY_MS;
  }
  const parent = yield* projections
    .getThreadRecords(parentThreadId, ["subagents"])
    .pipe(Effect.orElseSucceed(() => null));
  if (parent === null) return false;
  const matching = parent.subagents.filter(
    (task) =>
      task.remoteChild !== undefined &&
      (task.remoteChild.runId !== undefined
        ? runKey === `${task.remoteChild.threadId}:${task.remoteChild.runId}`
        : runKey.startsWith(`${task.remoteChild.threadId}:`)),
  );
  if (matching.length === 0) return false;
  return matching.every((task) =>
    ["completed", "failed", "cancelled", "interrupted"].includes(task.status),
  );
});
/** One prompt holds this much; what is left follows directly. */
const MAX_JOINED_CHARS = 60_000;
const MAX_JOINED = 25;

/** `queued-message.promote-to-steer` refuses automatic messages from anyone but the worker. */
export const STEER_COMMAND_PREFIX = "server:lead-reports-steer:";
export const steersLeadReport = (commandId: string): boolean =>
  commandId.startsWith(STEER_COMMAND_PREFIX);

export const groupsReports = (thread: Lead): boolean => leadReportsOn() && isLeadThread(thread);

type ReportMessage = Pick<
  OrchestrationV2ConversationMessage,
  | "createdBy"
  | "creationSource"
  | "scheduledTaskId"
  | "notification"
  | "delegatedCompletion"
  | "idleCompaction"
  | "text"
  | "attachments"
  | "askingProviderThreadId"
> & { readonly id?: string; readonly messageId?: string };

/** The message that carries an answer, whoever gave it. The lead waits for that. */
const isAnswer = ({ id, messageId }: ReportMessage): boolean =>
  (messageId ?? id ?? "").startsWith("async-answer:");

/** T3 Code's own upkeep and the provider's own background wakes are not reports. */
export const isReport = (message: ReportMessage): boolean =>
  message.askingProviderThreadId === undefined &&
  !isAnswer(message) &&
  message.idleCompaction === undefined &&
  !isSlashCommand(message) &&
  message.creationSource !== "provider" &&
  (message.createdBy !== "user" || message.scheduledTaskId !== undefined);

/** A queued run that is a report to a lead and not on hold. */
export const waitsForLead = (
  thread: Lead,
  run: Pick<OrchestrationV2Run, "userMessageId" | "queueHeld">,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): boolean => {
  const message = messages.find((candidate) => candidate.id === run.userMessageId);
  return (
    run.queueHeld !== true && message !== undefined && groupsReports(thread) && isReport(message)
  );
};

type Tasks = ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "status">>;

/** Failures, questions, quota holds and approvals never wait. */
export const isUrgent = (
  message: Pick<ReportMessage, "id" | "messageId" | "notification" | "delegatedCompletion">,
  tasks: Tasks,
): boolean =>
  message.notification?.outcome === "failed" ||
  message.notification?.source.kind === "delegated_task" ||
  isQuotaHoldWake(message) ||
  (message.delegatedCompletion?.taskIds ?? []).some(
    (id) => tasks.find((task) => task.id === id)?.status === "failed",
  );

const isLive = (run: Pick<OrchestrationV2Run, "status">): boolean =>
  ["preparing", "starting", "running", "waiting"].includes(run.status);

/** A turn T3 Code asked for on its own, such as a lead's note: nothing may join it. */
const isPrivate = (run: OrchestrationV2Run): boolean =>
  run.outputSchema !== undefined || run.freshContext === true;

/** What the lead does right now, as far as a new report is concerned. */
export function leadTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): { readonly run: OrchestrationV2Run; readonly kind: "private" | "user" | "reports" } | null {
  const run = projection.runs.find(isLive);
  if (run === undefined) return null;
  if (run.outputSchema !== undefined) return { run, kind: "private" };
  const fromUser = projection.messages.some(
    (message) =>
      message.role === "user" &&
      (message.runId === run.id || message.id === run.userMessageId) &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined,
  );
  if (fromUser) return { run, kind: "user" };
  return { run, kind: isPrivate(run) ? "private" : "reports" };
}

type SteerProjection = Parameters<typeof unattendedSteerAllowed>[0];

/**
 * A question answered by message holds up nothing, and such a card can stay open for hours. Only
 * one the turn itself waits on keeps reports out of it.
 */
export const ignoringOpenCards = <Projection extends SteerProjection>(
  projection: Projection,
): Projection => ({
  ...projection,
  runtimeRequests: projection.runtimeRequests.filter(
    (request) => request.responseCapability.type !== "message",
  ),
});

/**
 * How a new report reaches a lead, or null to leave it to T3 Code: `steer` into the running turn,
 * `wait` behind it, or `defer` while the lead is idle, until LeadReportsWorkerFork starts it.
 */
export function leadReportRoute(
  projection: SteerProjection & Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  command: Dispatch,
  delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"],
  modelSelection: ModelSelection,
): "steer" | "wait" | "defer" | null {
  if (
    !groupsReports(projection.thread) ||
    !isReport(command) ||
    // It says that this very turn is cut off.
    cutRunOf(command.messageId) !== undefined ||
    command.freshContext === true ||
    command.outputSchema !== undefined ||
    command.modelSelection !== undefined ||
    command.steerFollowUpOfRunId !== undefined ||
    command.restartContinuationOfRunId !== undefined ||
    command.manualContinuationOfRunId !== undefined ||
    command.usageLimitContinuationOfRunId !== undefined ||
    // The sender insists on being read now, which is the one mark for urgent there is.
    command.deliveryIntent === "steer" ||
    command.deliveryIntent === "restart"
  ) {
    return null;
  }
  const urgent = isUrgent({ ...command, delegatedCompletion }, projection.subagents);
  const turn = leadTurn(projection);
  if (turn === null) return urgent ? null : "defer";
  if (turn.kind === "private" || (turn.kind === "user" && !urgent)) return "wait";
  if (restartHoldBlocksSteer(projection.runs, [])) return "wait";
  return unattendedSteerAllowed(
    ignoringOpenCards(projection),
    turn.run.id,
    modelSelection,
    command.attachments.length > 0,
  )
    ? "steer"
    : "wait";
}

/**
 * Whether the next queued run is a report that came in after the last turn, while the lead was
 * idle, and still waits for others. One queued during that turn goes as soon as it has ended.
 */
export function waitsForMoreReports(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages" | "subagents">,
  next: OrchestrationV2Run,
  lastRun: OrchestrationV2Run | null,
  now: DateTime.Utc,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === next.userMessageId);
  return (
    groupsReports(projection.thread) &&
    message !== undefined &&
    mayJoin(next, message) &&
    !isUrgent(message, projection.subagents) &&
    lastRun?.completedAt != null &&
    DateTime.isGreaterThan(next.requestedAt, lastRun.completedAt) &&
    DateTime.toEpochMillis(now) - DateTime.toEpochMillis(next.requestedAt) < IDLE_WAIT_MS
  );
}

/** A parent waits for the answer to this very message, so it stays a turn of its own. */
export const answersTask = (run: Pick<OrchestrationV2Run, "delegatedTaskId">): boolean =>
  run.delegatedTaskId !== undefined;

/** Queued reports that may share a turn with others. */
const mayJoin = (run: OrchestrationV2Run, message: OrchestrationV2ConversationMessage): boolean =>
  isReport(message) &&
  message.attachments.length === 0 &&
  !isPrivate(run) &&
  run.queueHeld !== true &&
  run.steerWhenReadyRunId === undefined &&
  run.manualContinuationOfRunId === undefined &&
  run.restartContinuationOfRunId === undefined &&
  run.usageLimitContinuationOfRunId === undefined;

/**
 * Which of a lead's queued runs starts next: the user's own message before reports that came
 * earlier, which follow together. Nothing passes a turn of T3 Code's own, such as a continuation.
 */
export function nextForLead(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  waiting: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | undefined {
  const runs = cutFirst(waiting);
  if (!groupsReports(projection.thread)) return runs[0];
  if (restartHoldDelaysReports(projection.runs, projection.messages, [])) return undefined;
  for (const run of runs) {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    if (message === undefined) break;
    if (message.createdBy === "user" && message.scheduledTaskId === undefined) return run;
    if (!mayJoin(run, message)) break;
  }
  return runs[0];
}

interface Joining {
  readonly run: OrchestrationV2Run;
  readonly message: OrchestrationV2ConversationMessage;
}

/** The queued reports, in delivery order, that go into the turn of `first`. */
export function reportsJoining(
  thread: Lead,
  first: OrchestrationV2Run,
  queued: ReadonlyArray<OrchestrationV2Run>,
  messageOf: (run: OrchestrationV2Run) => OrchestrationV2ConversationMessage | undefined,
): ReadonlyArray<Joining> {
  const firstMessage = messageOf(first);
  if (!groupsReports(thread) || firstMessage === undefined || !mayJoin(first, firstMessage)) {
    return [];
  }
  const joining: Array<Joining> = [];
  let room = MAX_JOINED_CHARS - firstMessage.text.length;
  for (const run of queued) {
    if (run.id === first.id || answersTask(run)) continue;
    const message = messageOf(run);
    if (message === undefined || !mayJoin(run, message)) continue;
    room -= message.text.length;
    // Stops at the first that does not fit, so one sender's messages keep their order.
    if (room < 0 || joining.length + 1 >= MAX_JOINED) break;
    joining.push({ run, message });
  }
  return joining;
}

/** Moves a queued report into the starting run: its own run ends, its message becomes a steer. */
export function joinRunEvents(input: {
  readonly joining: Joining;
  readonly host: OrchestrationV2Run;
  readonly providerThreadId: NonNullable<OrchestrationV2TurnItem["providerThreadId"]>;
  readonly ordinal: number;
  readonly tasks: ReadonlyArray<OrchestrationV2Subagent>;
  readonly cancellation: ReadonlyArray<EventWithoutId>;
  readonly now: DateTime.Utc;
}): ReadonlyArray<EventWithoutId> {
  const { host, now, ordinal } = input;
  const message = {
    ...input.joining.message,
    runId: host.id,
    nodeId: host.rootNodeId,
    updatedAt: now,
  };
  const item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> = {
    createdBy: message.createdBy,
    creationSource: message.creationSource,
    ...(message.scheduledTaskId === undefined ? {} : { scheduledTaskId: message.scheduledTaskId }),
    ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
    id: IdAllocator.derive.userTurnItem({ messageId: message.id }),
    threadId: host.threadId,
    runId: host.id,
    nodeId: host.rootNodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    // Pending until the prompt went out. T3 Code queues a pending one again when the turn ends.
    status: "pending",
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "user_message",
    messageId: message.id,
    inputIntent: "promoted_queued_to_steer",
    text: message.text,
    attachments: message.attachments,
    ...(message.context ? { context: message.context } : {}),
  };
  const target = {
    threadId: host.threadId,
    runId: host.id,
    ...(host.rootNodeId === null ? {} : { nodeId: host.rootNodeId }),
    providerInstanceId: host.providerInstanceId,
    occurredAt: now,
  };
  return [
    // The message leaves its run first, so nothing takes that run's end for a lost delivery.
    { type: "message.updated", ...target, payload: message },
    ...input.cancellation,
    {
      type: "turn-item.updated",
      ...target,
      payload: notificationTurnItem(item, message, input.tasks),
    },
  ];
}

/** A queued run's end says nothing about its report once that joined another turn. */
export const leftItsRun = (
  message: Pick<OrchestrationV2ConversationMessage, "runId">,
  runId: RunId,
): boolean => leadReportsOn() && message.runId !== null && message.runId !== runId;

/**
 * A joined pull request update, question or quota hold the provider did not get, for `isUnreadSteer`.
 * T3 Code itself brings back a child's unread result (`isDelegatedResultItem`).
 */
export const isUnreadReport = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "notification" &&
  item.status === "pending" &&
  ((item.source.kind === "monitor" && item.source.pullRequest !== undefined) ||
    (item.source.kind === "delegated_task" && item.outcome === "updated") ||
    isQuotaHoldWake(item));

/** `isUnreadReport` for the threads a restart looks through, on a turn item `item`. */
export const unreadReportRows = (sql: SqlClient.SqlClient) => sql`(
  item.type = 'notification' AND item.status = 'pending' AND (
    (
      json_extract(item.payload_json, '$.source.kind') = 'delegated_task'
      AND json_extract(item.payload_json, '$.outcome') = 'updated'
    )
    OR (
      (
        json_extract(item.payload_json, '$.source.kind') = 'subagent'
        OR (
          json_extract(item.payload_json, '$.source.kind') = 'background_task'
          AND json_extract(item.payload_json, '$.source.work') = 'subagent'
        )
      )
      AND json_extract(item.payload_json, '$.outcome') = 'updated'
      AND substr(item.turn_item_id, 1, ${QUOTA_HOLD_TURN_ITEM_PREFIX.length}) = ${QUOTA_HOLD_TURN_ITEM_PREFIX}
    )
    OR (
      json_extract(item.payload_json, '$.source.kind') = 'monitor'
      AND json_type(item.payload_json, '$.source.pullRequest') IS NOT NULL
    )
  )
)`;

const senderOf = (message: OrchestrationV2ConversationMessage): string =>
  message.delegatedCompletion !== undefined
    ? "a thread you started, which finished a turn"
    : (message.notification?.summary ??
      (message.linkedSender?.title !== undefined
        ? `the agent in thread ${JSON.stringify(message.linkedSender.title)}`
        : message.senderThreadId !== undefined
          ? `the agent in thread ${message.senderThreadId}`
          : message.scheduledTaskId !== undefined
            ? "a scheduled task"
            : "T3 Code"));

const section = (index: number, count: number, from: string, text: string): string =>
  `<report number="${index}" of="${count}" from=${JSON.stringify(from)}>\n${text}\n</report>`;

type Store = Pick<ProjectionStoreV2Shape, "getThreadRecords">;

interface JoinedReport {
  readonly message: OrchestrationV2ConversationMessage;
  readonly item: OrchestrationV2TurnItem;
}

/** The reports that joined this turn and have not reached the provider yet, in order. */
export const joinedReports = Effect.fn("LeadReports.joined")(function* (
  store: Store,
  threadId: ThreadId,
  runId: RunId,
) {
  const { turnItems } = yield* getRecordsWithoutLinks(store, threadId, ["turnItems"], {
    turnItemRunIds: [runId],
    turnItemTypes: ["user_message", "notification"],
    turnItemStatuses: ["pending"],
  });
  if (turnItems.length === 0) return [];
  const { messages } = yield* getRecordsWithoutLinks(store, threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["user"],
  });
  const byItem = new Map(
    messages.map((message) => [
      IdAllocator.derive.userTurnItem({ messageId: message.id }) as string,
      message,
    ]),
  );
  return turnItems
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .flatMap((item): ReadonlyArray<JoinedReport> => {
      const message = byItem.get(item.id);
      return message === undefined || !isReport(message) ? [] : [{ message, item }];
    });
});

/** Puts the joined reports behind the turn's own one, each under its sender's name. */
export function withJoinedReports(
  input: ProviderAdapterTurnInput,
  own: OrchestrationV2ConversationMessage | undefined,
  reports: ReadonlyArray<JoinedReport>,
): ProviderAdapterTurnInput {
  const { text } = input.message;
  // A restarted turn's prompt already carries what was steered into it.
  const missing = reports.filter(
    ({ message }) => message.id !== input.message.messageId && !text.includes(message.text),
  );
  if (missing.length === 0 || own === undefined) return input;
  const context = text.slice(0, input.inlineContextLength ?? 0);
  const count = missing.length + 1;
  return {
    ...input,
    message: {
      ...input.message,
      text: [
        `${context}${count} reports arrived together, each from a different source unless it says otherwise. Handle every one of them, and don't mix up who said what.`,
        section(1, count, senderOf(own), text.slice(context.length)),
        ...missing.map(({ message }, index) =>
          section(
            index + 2,
            count,
            senderOf(message),
            withMessageSenderNote(message, message.text),
          ),
        ),
      ].join("\n\n"),
    },
  };
}

/** The events that say the provider got the joined reports. */
export const reportsReceived = (
  reports: ReadonlyArray<JoinedReport>,
  run: Pick<OrchestrationV2Run, "providerInstanceId">,
  now: DateTime.Utc,
): ReadonlyArray<EventWithoutId> =>
  reports.map(({ item }) => ({
    type: "turn-item.updated",
    threadId: item.threadId,
    ...(item.runId === null ? {} : { runId: item.runId }),
    ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: { ...item, status: "completed", completedAt: now, updatedAt: now },
  }));

/** Whether the provider never got the prompt of this turn, which has ended. */
export const neverRead = (
  run: Pick<OrchestrationV2Run, "activeAttemptId">,
  providerTurns: Parameters<typeof delegatedDeliveryFailedBeforePrompt>[1],
): boolean =>
  delegatedDeliveryFailedBeforePrompt(
    { status: "failed", activeAttemptId: run.activeAttemptId },
    providerTurns,
  );

/** Child results that joined a turn, which has ended, and reached the provider with it. */
export const deliveredChildResults = Effect.fn("LeadReports.deliveredChildResults")(function* (
  store: Store,
  threadId: ThreadId,
  run: Pick<OrchestrationV2Run, "id" | "userMessageId" | "activeAttemptId">,
) {
  const { thread, messages } = yield* getRecordsWithoutLinks(store, threadId, ["messages"], {
    messageRunIds: [run.id],
    messageRoles: ["user"],
  });
  const results = messages.filter(
    (message) => message.delegatedCompletion !== undefined && message.id !== run.userMessageId,
  );
  if (results.length === 0 || !groupsReports(thread)) return [];
  const { turnItems, providerTurns } = yield* getRecordsWithoutLinks(
    store,
    threadId,
    ["turnItems", "providerTurns"],
    {
      turnItemRunIds: [run.id],
      turnItemTypes: ["notification"],
      turnItemStatuses: ["completed"],
      providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
    },
  );
  // A prompt that was dropped after all took its reports along.
  if (neverRead(run, providerTurns)) return [];
  const received = new Set<string>(turnItems.map(({ id }) => id));
  return results
    .map(({ id }): MessageId => id)
    .filter((messageId) => received.has(IdAllocator.derive.userTurnItem({ messageId })));
});
