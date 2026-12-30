/**
 * Fork: the receiving half of a move that brings the whole thread. The history comes ahead of the
 * thread, part by part, because one write of a long one kept every other thread waiting for
 * seconds. Until `t3_thread_import` writes the thread itself, no list, search or count shows it.
 */
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ScheduledTaskId,
  type ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import { linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type MovedMessage,
  MovedThreadState,
  type ThreadImportPartInput,
  type ThreadImportPartResult,
} from "@t3tools/contracts/threadMoveFork";
import { checkInLeadId, checkInTaskId } from "@t3tools/shared/leadThreads";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { movedRequestId, movedTags } from "@t3tools/shared/movedThread";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { importedMessageEvents } from "../../orchestration-v2/importedHistory.ts";
import { encodeMovedLead, movedLeadMessageId } from "../../orchestration-v2/MovedLeadFork.ts";
import { DELETED_THREAD_CONTENT_TABLES } from "../../orchestration-v2/ProjectionMaintenance.ts";
import { importedThreadId } from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../../serverActivation.ts";

const EVENT_PREFIX = "thread-arrival:v1";
/** Its sender retries for minutes, so what is still here after a day was given up. */
const ABANDONED_AFTER = { days: 1 } as const;
const DELETE_BATCH = 500;

const StateJson = Schema.fromJsonString(MovedThreadState);
const encodeState = Schema.encodeEffect(StateJson);
const decodeState = Schema.decodeEffect(StateJson);

interface ArrivalRow {
  readonly digest: string;
  readonly total: number;
  readonly state_json: string | null;
}

interface Landing {
  readonly projectId: ProjectId;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const isFailure = Schema.is(OrchestratorMcpFailure);
const unavailable = (cause: unknown) =>
  isFailure(cause)
    ? cause
    : new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The moved thread could not be stored here yet.",
      });

/**
 * A lead hides its plain replies as its own work, and what it said to the user is a tool step. So
 * those words arrive as that step again, or the user would find half of the conversation gone.
 */
const movedMessageEvents = (
  threadId: ThreadId,
  index: number,
  message: MovedMessage,
): ReadonlyArray<OrchestrationV2DomainEvent> =>
  importedMessageEvents({ prefix: EVENT_PREFIX, threadId, index, message }).flatMap((event) => {
    if (message.said !== true) return [event];
    if (event.type !== "turn-item.updated" || event.payload.type !== "assistant_message") return [];
    const { type: _type, messageId: _id, text, streaming: _streaming, ...item } = event.payload;
    return [
      {
        ...event,
        payload: {
          ...item,
          type: "dynamic_tool",
          // As providers name it; the bare name could be any server's tool.
          toolName: `mcp__t3-code__${SEND_TO_USER_TOOL_NAME}`,
          input: {},
          output: { sentMessage: text },
        },
      },
    ];
  });

export class ThreadArrival extends Context.Service<
  ThreadArrival,
  {
    /** Stores one part. Repeating it, or starting over after a lost reply, changes nothing. */
    readonly part: (
      input: ThreadImportPartInput,
    ) => Effect.Effect<ThreadImportPartResult, OrchestratorMcpFailure>;
    /** What the thread is written with, in the same transaction. Empty for an ordinary import. */
    readonly land: (
      threadId: ThreadId,
      landing: Landing,
    ) => Effect.Effect<
      {
        readonly thread: Partial<OrchestrationV2AppThread>;
        readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      },
      OrchestratorMcpFailure
    >;
    /** Sends what waited in the queue and sets up the scheduled tasks, once each. */
    readonly settle: (
      threadId: ThreadId,
      landing: Landing,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    /** The import was refused for good, so what came ahead of it goes. */
    readonly discard: (threadId: ThreadId) => Effect.Effect<void>;
    /** Drops what arrived for moves whose sender never came back. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/peer/handoff/ThreadArrivalFork/ThreadArrival") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const crypto = yield* Digest.Digest;
  const locks = yield* KeyedLock.make<ThreadId>();

  const rowOf = (threadId: ThreadId) =>
    Effect.map(
      sql<ArrivalRow>`
        SELECT digest, total, state_json FROM t3_fork_thread_arrivals WHERE thread_id = ${threadId}`,
      (rows) => rows[0],
    );
  // A part is one transaction and parts come in order, so the count is where to go on.
  const storedCount = (threadId: ThreadId) =>
    Effect.map(
      sql<{ readonly stored: number }>`
        SELECT COUNT(*) AS stored FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}`,
      (rows) => rows[0]?.stored ?? 0,
    );
  const hasThread = (threadId: ThreadId) =>
    Effect.map(
      sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`,
      (rows) => rows.length > 0,
    );
  const now = Effect.map(DateTime.now, DateTime.formatIso);

  /** Deletes in small steps, so others can write in between. The row goes last, for a restart. */
  const remove = Effect.fn("ThreadArrival.remove")(function* (threadId: ThreadId) {
    if (yield* hasThread(threadId)) return;
    const drain = Effect.fnUntraced(function* (table: string, column: string) {
      for (;;) {
        const gone = yield* sql`
          DELETE FROM ${sql(table)} WHERE rowid IN (
            SELECT rowid FROM ${sql(table)} WHERE ${sql(column)} = ${threadId} LIMIT ${DELETE_BATCH}
          ) RETURNING 1 AS gone`;
        yield* Effect.yieldNow;
        if (gone.length < DELETE_BATCH) return;
      }
    });
    for (const table of DELETED_THREAD_CONTENT_TABLES) yield* drain(table, "thread_id");
    yield* drain("orchestration_events", "stream_id");
    yield* sql`DELETE FROM t3_fork_thread_arrivals WHERE thread_id = ${threadId}`;
  });

  const store = Effect.fn("ThreadArrival.store")(function* (
    threadId: ThreadId,
    { part }: ThreadImportPartInput,
  ) {
    if (yield* hasThread(threadId)) return { stored: 0, landed: true };
    if (part.type === "discard") {
      yield* remove(threadId);
      return { stored: 0, landed: false };
    }
    let row = yield* rowOf(threadId);
    if (part.type === "begin") {
      if (row !== undefined && (row.digest !== part.digest || row.total !== part.total)) {
        yield* remove(threadId);
        row = undefined;
      }
      yield* sql`
        INSERT INTO t3_fork_thread_arrivals (thread_id, digest, total, state_json, updated_at)
        VALUES (${threadId}, ${part.digest}, ${part.total}, NULL, ${yield* now})
        ON CONFLICT (thread_id) DO UPDATE SET updated_at = excluded.updated_at`;
      return { stored: row === undefined ? 0 : yield* storedCount(threadId), landed: false };
    }
    if (row === undefined || row.digest !== part.digest)
      return yield* invalid("This part belongs to no move that began here.");
    const stored = yield* storedCount(threadId);
    if (part.type === "state") {
      if (stored !== row.total)
        return yield* invalid(`Only ${stored} of ${row.total} messages arrived.`);
      yield* sql`
        UPDATE t3_fork_thread_arrivals
        SET state_json = ${yield* encodeState(part.state)}, updated_at = ${yield* now}
        WHERE thread_id = ${threadId}`;
      return { stored, landed: false };
    }
    if (part.from > stored || part.from + part.messages.length > row.total)
      return yield* invalid(`The next message to send is number ${stored}.`);
    const events = part.messages.flatMap((message, offset) =>
      part.from + offset < stored ? [] : movedMessageEvents(threadId, part.from + offset, message),
    );
    if (events.length > 0) {
      yield* sink.write({ events });
      yield* sql`
        UPDATE t3_fork_thread_arrivals SET updated_at = ${yield* now} WHERE thread_id = ${threadId}`;
    }
    return { stored: Math.max(stored, part.from + part.messages.length), landed: false };
  });

  const part: ThreadArrival["Service"]["part"] = Effect.fn("ThreadArrival.part")(function* (input) {
    if (
      input.part.type === "messages" &&
      input.part.messages.some(({ createdAt }) => DateTime.make(createdAt)._tag === "None")
    )
      return yield* invalid("Every message needs a createdAt that is a date.");
    const threadId = yield* importedThreadId(crypto, input.source);
    return yield* locks
      .withLock(threadId, store(threadId, input).pipe(Effect.uninterruptible))
      .pipe(Effect.mapError(unavailable));
  });

  const stateOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const row = yield* rowOf(threadId);
    if (row === undefined) return undefined;
    if (row.state_json === null) return yield* unavailable(null);
    return { total: row.total, state: yield* decodeState(row.state_json) };
  });

  const land: ThreadArrival["Service"]["land"] = Effect.fn("ThreadArrival.land")(function* (
    threadId,
    { projectId, linkOrigin },
  ) {
    const arrived = yield* stateOf(threadId);
    if (arrived === undefined) return { thread: {}, events: [] };
    const { state, total } = arrived;
    const fenced = linkOrigin !== undefined && linkOriginIsFenced(linkOrigin);
    const occurredAt = yield* DateTime.now;
    // Over a limited link a move may take tools away here, never switch one on.
    const allowed = (switches: Readonly<Record<string, boolean>> | undefined) =>
      fenced ? Record.filter(switches ?? {}, (on) => !on) : (switches ?? {});
    const cards = state.cards.flatMap(({ request, item }, index) => {
      if (item.type !== "user_input_request") return [];
      const id = movedRequestId(threadId, request.id) as typeof request.id;
      const nodeId = NodeId.make(`node:${id}`);
      const base = { threadId, nodeId, occurredAt };
      const place = {
        threadId,
        runId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
      };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          ...base,
          id: EventId.make(`${EVENT_PREFIX}:node:${threadId}:${id}`),
          type: "node.updated",
          payload: {
            ...place,
            id: nodeId,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            runtimeRequestId: id,
            checkpointScopeId: null,
            startedAt: request.createdAt,
            completedAt: null,
          },
        },
        {
          ...base,
          id: EventId.make(`${EVENT_PREFIX}:card:${threadId}:${id}`),
          type: "turn-item.updated",
          payload: {
            ...item,
            ...place,
            id: TurnItemId.make(`turn-item:${id}`),
            nodeId,
            parentItemId: null,
            ordinal: total + index + 1,
            requestId: id,
          },
        },
        {
          ...base,
          id: EventId.make(`${EVENT_PREFIX}:request:${threadId}:${id}`),
          type: "runtime-request.updated",
          payload: { ...request, id, nodeId, providerTurnId: null, nativeRequestRef: null },
        },
      ];
      return events;
    });
    const lead: ReadonlyArray<OrchestrationV2DomainEvent> =
      state.lead === undefined
        ? []
        : [
            {
              id: EventId.make(`${EVENT_PREFIX}:lead:${threadId}`),
              type: "message.updated",
              threadId,
              occurredAt,
              payload: {
                createdBy: "system",
                creationSource: "server",
                id: MessageId.make(movedLeadMessageId(threadId)),
                threadId,
                runId: null,
                nodeId: null,
                role: "system",
                text: yield* encodeMovedLead(state.lead),
                attachments: [],
                streaming: false,
                createdAt: occurredAt,
                updatedAt: occurredAt,
              },
            },
          ];
    return {
      thread: {
        tags: movedTags(
          threadId,
          state.tags,
          state.cards.map(({ request }) => request.id),
        ),
        autoSettleDisabledAt: state.autoSettleDisabledAt,
        lastVisitedAt: state.lastVisitedAt,
        leadSince: state.leadSince,
        ...(state.toolOverrides === undefined
          ? {}
          : {
              toolOverrides: {
                mcpServers: allowed(state.toolOverrides.mcpServers),
                skills: allowed(state.toolOverrides.skills),
              },
            }),
        ...(state.pullRequests.length === 0 ? {} : { pullRequests: state.pullRequests }),
        ...(state.issues.length === 0
          ? {}
          : { issues: state.issues.map((issue) => ({ ...issue, projectId })) }),
      },
      events: [...lead, ...cards],
    };
  }, Effect.mapError(unavailable));

  const settle: ThreadArrival["Service"]["settle"] = Effect.fn("ThreadArrival.settle")(function* (
    threadId,
    landing,
  ) {
    const arrived = yield* stateOf(threadId);
    if (arrived === undefined) return;
    const fenced = landing.linkOrigin !== undefined && linkOriginIsFenced(landing.linkOrigin);
    for (const task of arrived.state.scheduledTasks) {
      const id = ScheduledTaskId.make(
        checkInLeadId(task.id) === null ? `${threadId}:${task.id}` : checkInTaskId(threadId),
      );
      // A webhook has no address here yet, and a script would be the other machine's command.
      const needsUser = fenced || task.schedule.type === "webhook" || task.gateScript !== undefined;
      const { schedule } = task;
      yield* tasks
        .upsert({
          id,
          title: task.title,
          prompt: task.prompt,
          enabled: task.enabled && !needsUser,
          schedule: schedule.type === "webhook" ? { ...schedule, signature: null } : schedule,
          projectId: landing.projectId,
          threadId,
          ...(task.threadMode === undefined ? {} : { threadMode: task.threadMode }),
          sendMode: task.sendMode,
          workspaceStrategy: { type: "root" },
          modelSelection: task.modelSelection,
          runtimeMode: landing.runtimeMode,
          interactionMode: landing.interactionMode,
          ...(task.gateScript === undefined ? {} : { gateScript: task.gateScript }),
          createdBy: task.createdBy,
          creationSource: task.creationSource,
        })
        .pipe(
          // One task that no longer fits must not keep the thread from arriving.
          Effect.catch((cause) =>
            Effect.logWarning("thread-arrival.task-failed", { threadId, taskId: task.id, cause }),
          ),
        );
    }
    for (const [index, message] of arrived.state.queue.entries()) {
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:thread-arrival:${threadId}:queue:${index}`),
          threadId,
          messageId: MessageId.make(`${threadId}:queued:${index}`),
          text: message.text,
          attachments: [],
          ...(message.sender ?? { createdBy: "user" as const, creationSource: "server" as const }),
          ...(message.notification === undefined ? {} : { notification: message.notification }),
          dispatchMode: { type: "queue_after_active" },
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: landing.runtimeMode,
            interactionMode: landing.interactionMode,
          }),
        );
    }
    yield* sql`DELETE FROM t3_fork_thread_arrivals WHERE thread_id = ${threadId}`;
  }, Effect.mapError(unavailable));

  const discard: ThreadArrival["Service"]["discard"] = (threadId) =>
    locks.withLock(threadId, remove(threadId)).pipe(Effect.ignoreCause({ log: true }));

  const sweep = Effect.gen(function* () {
    const before = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, ABANDONED_AFTER));
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM t3_fork_thread_arrivals WHERE updated_at < ${before}`;
    yield* Effect.forEach(rows, (row) => discard(ThreadId.make(row.thread_id)), { discard: true });
  }).pipe(Effect.ignoreCause({ log: true }));
  yield* forkParked(sweep.pipe(Effect.andThen(Effect.sleep("6 hours")), Effect.forever));

  return ThreadArrival.of({ part, land, settle, discard, sweep });
});

export const layer = Layer.effect(ThreadArrival, make);
