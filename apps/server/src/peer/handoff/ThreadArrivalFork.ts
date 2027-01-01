/**
 * Fork: the receiving half of a move that brings the whole thread, whose history comes ahead in
 * parts. Writing the thread itself decides whose it is: before that it is the sender's, after it
 * ours, and what is left to do is retried here. In between nothing may touch what arrived.
 */
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  type ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2LinkOrigin,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  type MovedMessage,
  MovedThreadState,
  type ThreadImportPartInput,
  type ThreadImportPartResult,
} from "@t3tools/contracts/threadMoveFork";
import {
  arrivedTags,
  checkInLeadId,
  checkInTaskId,
  hasCopiedLeadTags,
  LED_BY_TAG_PREFIX,
} from "@t3tools/shared/leadThreads";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { movedRequestId, movedTags, queuedPrefix } from "@t3tools/shared/movedThread";
import { snoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { noBranchNote } from "./movedNoteFork.ts";
import { landFamily } from "./familyLandingFork.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import { asReporting, CarriedMessage } from "../../orchestration-v2/FamilyUpdateFork.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { importedMessageEvents } from "../../orchestration-v2/importedHistory.ts";
import { heardItem } from "../../orchestration-v2/LeadHeardFork.ts";
import { encodeMovedLead } from "../../orchestration-v2/MovedLeadFork.ts";
import { DELETED_THREAD_CONTENT_TABLES } from "../../orchestration-v2/ProjectionMaintenance.ts";
import { importedThreadId } from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../../serverActivation.ts";

const EVENT_PREFIX = "thread-arrival:v1";
/** Its sender retries for minutes, so what is still here after a day was given up. */
const ABANDONED_AFTER = { days: 1 } as const;
const DELETE_BATCH = 500;
const MAX_MESSAGES = 100_000;
/** Of everything on its way here, so that no linked machine can fill the disk. */
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_PART_BYTES = 2 * 1024 * 1024;
const MAX_STATE_BYTES = 32 * 1024 * 1024;
/** A task that came due on the way runs this long after it arrived. */
const OVERDUE_AFTER = { seconds: 10 } as const;

const StateJson = Schema.fromJsonString(MovedThreadState);
const encodeState = Schema.encodeEffect(StateJson);
const decodeState = Schema.decodeEffect(StateJson);

interface ArrivalRow {
  readonly digest: string;
  readonly total: number;
  readonly state_json: string | null;
  readonly limits_json: string | null;
}

/**
 * What the link may do here, fixed when the thread is written. The user can lift the thread's own
 * limits right after, and that must not reach what is started later from stored data.
 */
const Limits = Schema.Struct({
  fenced: Schema.Boolean,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  here: EnvironmentId,
  /** The parent's tasks here that came along in the queue, by the run each had where it waited. */
  waiting: Schema.optionalKey(Schema.Array(Schema.Struct({ taskId: NodeId, runId: RunId }))),
});
type Limits = typeof Limits.Type;
const LimitsJson = Schema.fromJsonString(Limits);
const encodeLimits = Schema.encodeEffect(LimitsJson);
const decodeLimits = Schema.decodeEffect(LimitsJson);

interface Landing {
  readonly source: OrchestratorMcpThreadImportInput["source"];
  /** This environment. Only an ordinary import can leave it out. */
  readonly here?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly bundle?: OrchestratorMcpThreadImportInput["bundle"];
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** A model choice without what a link below full access may not pick. */
  readonly movedSelection?: (selection: ModelSelection) => Effect.Effect<ModelSelection>;
  /** Asks the machine the thread names as its own, over this one's link, as the thread `as`. */
  readonly confirmsMove?: (as: ThreadId) => Effect.Effect<boolean>;
}

const jsonSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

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

/** Everything that reads the user's words knows such a note by its id alone. */
const asSnoozeNotice = (event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent => {
  if (event.type === "message.updated") {
    const id = MessageId.make(snoozeTellMessageId(event.payload.id));
    return { ...event, payload: { ...event.payload, id } };
  }
  if (event.type !== "turn-item.updated" || event.payload.type !== "user_message") return event;
  const messageId = MessageId.make(snoozeTellMessageId(event.payload.messageId));
  return { ...event, payload: { ...event.payload, messageId } };
};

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
    if (message.snoozeNotice === true) return [asSnoozeNotice(event)];
    if (message.heard !== undefined) {
      if (event.type !== "turn-item.updated") return [];
      const item = heardItem(threadId, message.heard, event.payload.updatedAt);
      return [{ ...event, payload: { ...item, leadHeard: message.heard } }];
    }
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
    /** Runs the import that writes the thread. Meanwhile no part, clean-up or giving up changes it. */
    readonly whileLanding: <A, E, R>(
      threadId: ThreadId,
      write: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * What the thread is written with, in the same transaction. Empty for an ordinary import.
     * Fails unless exactly the parts are here that the import names.
     */
    readonly land: (
      threadId: ThreadId,
      landing: Landing,
    ) => Effect.Effect<
      {
        readonly thread: Partial<OrchestrationV2AppThread>;
        /** `checkout`: the one made for it, which has no branch when another folder has it. */
        readonly events: (
          checkout: { readonly branch: string | null } | undefined,
        ) => ReadonlyArray<OrchestrationV2DomainEvent>;
      },
      OrchestratorMcpFailure
    >;
    /**
     * Sends what waited in the queue and sets up the scheduled tasks, once each. The thread is here
     * by now, so a failure is not the sender's: it is tried again until it works.
     */
    readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
    /** Finishes what a stop cut off, and drops what arrived for moves whose sender never came back. */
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
  const scope = yield* Effect.scope;
  /** Imports that are writing their thread. A stop ends them, so nothing of this has to last. */
  const landing = new Set<ThreadId>();

  const rowOf = (threadId: ThreadId) =>
    Effect.map(
      sql<ArrivalRow>`
        SELECT digest, total, state_json, limits_json FROM t3_fork_thread_arrivals WHERE thread_id = ${threadId}`,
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
    yield* sql`DELETE FROM t3_fork_moved_leads WHERE thread_id = ${threadId}`;
    yield* sql`DELETE FROM t3_fork_thread_arrivals WHERE thread_id = ${threadId}`;
  });

  /** Counts what this part adds, less what it replaces, or refuses it. */
  const makeRoom = Effect.fnUntraced(function* (
    threadId: ThreadId,
    bytes: number,
    most: number,
    replaced = 0,
  ) {
    const [used] = yield* sql<{ readonly own: number | null; readonly total: number | null }>`
      SELECT SUM(bytes) FILTER (WHERE thread_id = ${threadId}) AS own, SUM(bytes) AS total
      FROM t3_fork_thread_arrivals`;
    const added = bytes - replaced;
    if (bytes > most || (used?.own ?? 0) + added > MAX_BYTES)
      return yield* invalid("This thread is too large to move here.");
    if (added > 0 && (used?.total ?? 0) + added > MAX_BYTES)
      return yield* invalid(
        "The other machine has no room for this thread right now. Try again later.",
      );
    yield* sql`
      UPDATE t3_fork_thread_arrivals SET bytes = bytes + ${added}, updated_at = ${yield* now}
      WHERE thread_id = ${threadId}`;
  });

  const store = Effect.fn("ThreadArrival.store")(function* (
    threadId: ThreadId,
    { part }: ThreadImportPartInput,
  ) {
    if (landing.has(threadId) || (yield* hasThread(threadId))) return { stored: 0, landed: true };
    if (part.type === "discard") {
      yield* remove(threadId);
      return { stored: 0, landed: false };
    }
    let row = yield* rowOf(threadId);
    if (part.type === "begin") {
      if (part.total > MAX_MESSAGES)
        return yield* invalid("This thread has too many messages to move here.");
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
      const state = yield* encodeState(part.state);
      // Together, or a stop in between would count a state that is not there.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* makeRoom(
            threadId,
            Buffer.byteLength(state),
            MAX_STATE_BYTES,
            Buffer.byteLength(row.state_json ?? ""),
          );
          if (part.state.lead !== undefined)
            yield* sql`
              INSERT INTO t3_fork_moved_leads (thread_id, lead_json)
              VALUES (${threadId}, ${yield* encodeMovedLead(part.state.lead)})
              ON CONFLICT (thread_id) DO UPDATE SET lead_json = excluded.lead_json`;
          yield* sql`
            UPDATE t3_fork_thread_arrivals SET state_json = ${state} WHERE thread_id = ${threadId}`;
        }),
      );
      return { stored, landed: false };
    }
    if (part.from > stored || part.from + part.messages.length > row.total)
      return yield* invalid(`The next message to send is number ${stored}.`);
    const events = part.messages.flatMap((message, offset) =>
      part.from + offset < stored ? [] : movedMessageEvents(threadId, part.from + offset, message),
    );
    if (events.length > 0) {
      yield* makeRoom(threadId, jsonSize(part.messages), MAX_PART_BYTES);
      yield* sink.write({ events });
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

  const whileLanding: ThreadArrival["Service"]["whileLanding"] = (threadId, write) =>
    locks
      .withLock(
        threadId,
        Effect.sync(() => landing.add(threadId)),
      )
      .pipe(Effect.andThen(write), Effect.ensuring(Effect.sync(() => landing.delete(threadId))));

  const land: ThreadArrival["Service"]["land"] = Effect.fn("ThreadArrival.land")(function* (
    threadId,
    {
      source,
      here,
      projectId,
      bundle,
      linkOrigin,
      runtimeMode,
      interactionMode,
      movedSelection,
      confirmsMove,
    },
  ) {
    const row = yield* rowOf(threadId);
    if (row?.digest !== source.partsDigest || row?.state_json === null)
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "What was sent ahead of this thread is no longer here. Move it again.",
      });
    if (row === undefined) return { thread: {}, events: () => [] };
    if (here === undefined) return yield* invalid("A moved thread needs to know where it arrives.");
    const { total } = row;
    const state = yield* decodeState(row.state_json);
    const fenced = linkOrigin !== undefined && linkOriginIsFenced(linkOrigin);
    if (fenced) {
      const narrow =
        movedSelection ??
        ((selection: ModelSelection) => Effect.succeed({ ...selection, options: [] }));
      const narrowed = yield* encodeState({
        ...state,
        queue: yield* Effect.forEach(state.queue, (message) =>
          message.modelSelection === undefined
            ? Effect.succeed(message)
            : Effect.map(narrow(message.modelSelection), (modelSelection) => ({
                ...message,
                modelSelection,
              })),
        ),
        scheduledTasks: yield* Effect.forEach(state.scheduledTasks, (task) =>
          Effect.map(narrow(task.modelSelection), (modelSelection) => ({
            ...task,
            modelSelection,
          })),
        ),
      });
      yield* sql`
        UPDATE t3_fork_thread_arrivals
        SET state_json = ${narrowed},
          bytes = bytes + ${Buffer.byteLength(narrowed) - Buffer.byteLength(row.state_json)}
        WHERE thread_id = ${threadId}`;
    }
    const occurredAt = yield* DateTime.now;
    const from = { environmentId: source.environmentId, threadId: source.threadId };
    const family = yield* landFamily(threads, threadId, state.family, {
      from,
      isLead: state.lead !== undefined,
      here,
      linkOrigin,
      confirmsMove,
      taggedHere: (tag) =>
        sql<{ readonly thread_id: ThreadId }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE substr(thread_id, -48) = ${tag.slice(LED_BY_TAG_PREFIX.length)}`.pipe(
          Effect.map((rows) => rows.map(({ thread_id }) => thread_id)),
          Effect.orDie,
        ),
    });
    const { waiting } = family;
    yield* sql`
      UPDATE t3_fork_thread_arrivals
      SET limits_json = ${yield* encodeLimits({ fenced, runtimeMode, interactionMode, here, waiting })}
      WHERE thread_id = ${threadId}`;
    const tags = movedTags(
      threadId,
      arrivedTags(state.tags, state.lead !== undefined),
      state.cards.map(({ request }) => request.id),
    );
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
            ordinal: total + index + 2,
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
    return {
      thread: {
        ...family.thread,
        tags: [...tags, ...family.tags],
        autoSettleDisabledAt: state.autoSettleDisabledAt,
        lastVisitedAt: state.lastVisitedAt,
        leadSince: hasCopiedLeadTags(state.tags, state.lead !== undefined) ? null : state.leadSince,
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
      events: (checkout: { readonly branch: string | null } | undefined) => [
        ...cards,
        ...family.events(occurredAt),
        ...(bundle?.branch == null || checkout === undefined || checkout.branch !== null
          ? []
          : importedMessageEvents({
              prefix: EVENT_PREFIX,
              threadId,
              index: total,
              message: {
                role: "user",
                text: noBranchNote(bundle.branch),
                createdAt: DateTime.formatIso(occurredAt),
                sender: { createdBy: "agent", creationSource: "server" },
              },
            })),
      ],
    };
  }, Effect.mapError(unavailable));

  const arriveTask = Effect.fnUntraced(function* (
    task: ScheduledTask,
    id: ScheduledTaskId,
    thread: OrchestrationV2ThreadShell,
    { fenced, runtimeMode, interactionMode }: Limits,
  ) {
    const { schedule } = task;
    // A webhook has no address here yet, and a script would be the other machine's command.
    const needsUser = fenced || schedule.type === "webhook" || task.gateScript !== undefined;
    const at = yield* DateTime.now;
    const isPast =
      schedule.type === "once" && Date.parse(schedule.runAt) <= DateTime.toEpochMillis(at);
    const hasRun =
      isPast && task.lastRunAt !== null && Date.parse(task.lastRunAt) >= Date.parse(schedule.runAt);
    const enabled = task.enabled && !needsUser && !hasRun;
    yield* tasks.upsert({
      id,
      title: task.title,
      prompt: task.prompt,
      enabled,
      schedule:
        schedule.type === "webhook"
          ? { ...schedule, signature: null }
          : isPast && enabled
            ? { type: "once", runAt: DateTime.formatIso(DateTime.add(at, OVERDUE_AFTER)) }
            : schedule,
      projectId: thread.projectId,
      threadId: thread.id,
      ...(task.threadMode === undefined ? {} : { threadMode: task.threadMode }),
      sendMode: task.sendMode,
      workspaceStrategy: { type: "root" },
      modelSelection: task.modelSelection,
      runtimeMode,
      interactionMode,
      ...(task.gateScript === undefined ? {} : { gateScript: task.gateScript }),
      createdBy: task.createdBy,
      creationSource: task.creationSource,
    });
  });

  type Queued = MovedThreadState["queue"][number];
  const senderOf = (message: Queued) =>
    message.sender ?? { createdBy: "user" as const, creationSource: "server" as const };

  /** Keeps a message in the queue without starting it, for the user to change, send or remove. */
  const hold = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    messageId: MessageId,
    message: Queued,
    taskId: NodeId | undefined,
  ) {
    const threadId = thread.id;
    const [last] = yield* sql<{ readonly ordinal: number }>`
      SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}`;
    const ordinal = (last?.ordinal ?? 0) + 1;
    const at = yield* DateTime.now;
    const modelSelection = message.modelSelection ?? thread.modelSelection;
    const providerInstanceId = modelSelection.instanceId;
    const runId = RunId.make(`run:${messageId}`);
    const nodeId = NodeId.make(`node:${messageId}`);
    const attemptId = RunAttemptId.make(`attempt:${messageId}`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${messageId}`);
    const base = { threadId, runId, nodeId, providerInstanceId, occurredAt: at };
    const eventId = (kind: string) => EventId.make(`${EVENT_PREFIX}:held-${kind}:${messageId}`);
    yield* sink.write({
      events: [
        {
          ...base,
          id: eventId("provider-thread"),
          type: "provider-thread.updated",
          payload: {
            id: providerThreadId,
            // A name no provider has. Starting the message then picks the one that fits.
            driver: ProviderDriverKind.make("moved"),
            providerInstanceId: ProviderInstanceId.make("moved"),
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
          } as Extract<OrchestrationV2DomainEvent, { type: "provider-thread.updated" }>["payload"],
        },
        {
          ...base,
          id: eventId("run"),
          type: "run.created",
          payload: {
            id: runId,
            threadId,
            ordinal,
            providerInstanceId,
            modelSelection,
            providerThreadId,
            userMessageId: messageId,
            rootNodeId: nodeId,
            activeAttemptId: attemptId,
            status: "queued",
            queueHeld: true,
            ...(taskId === undefined ? {} : { delegatedTaskId: taskId }),
            queuePosition: ordinal,
            requestedAt: at,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          ...base,
          id: eventId("attempt"),
          type: "run-attempt.created",
          payload: {
            id: attemptId,
            runId,
            attemptOrdinal: 1,
            rootNodeId: nodeId,
            providerInstanceId,
            providerThreadId,
            providerTurnId: null,
            reason: "initial",
            status: "pending",
            startedAt: null,
            completedAt: null,
          },
        },
        {
          ...base,
          id: eventId("node"),
          type: "node.updated",
          payload: {
            id: nodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "root_turn",
            status: "pending",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: null,
            completedAt: null,
          },
        },
        {
          ...base,
          id: eventId("message"),
          type: "message.updated",
          payload: {
            ...senderOf(message),
            id: messageId,
            threadId,
            runId,
            nodeId,
            role: "user",
            text: message.text,
            attachments: [],
            ...(message.context === undefined ? {} : { context: message.context }),
            ...(message.notification === undefined ? {} : { notification: message.notification }),
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        },
      ],
    });
  });

  const arriveMessage = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    message: Queued,
    index: number,
    { runtimeMode, interactionMode, waiting }: Limits,
  ) {
    const threadId = thread.id;
    const place = `${queuedPrefix(threadId)}${message.runId ?? index}`;
    const taskId = waiting?.find(({ runId }) => runId === message.runId)?.taskId;
    const messageId = MessageId.make(
      message.snoozeNotice === true ? snoozeTellMessageId(place) : place,
    );
    const isHere = threads
      .getMessagesById(threadId, [messageId])
      .pipe(Effect.map((found) => found.has(messageId)));
    if (yield* isHere) return;
    if (message.held === true) return yield* hold(thread, messageId, message, taskId);
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:thread-arrival:${threadId}:queue:${index}`),
        threadId,
        messageId,
        text: message.text,
        attachments: [],
        ...senderOf(message),
        ...(message.context === undefined ? {} : { context: message.context }),
        ...(message.modelSelection === undefined ? {} : { modelSelection: message.modelSelection }),
        ...(message.notification === undefined ? {} : { notification: message.notification }),
        dispatchMode: { type: "queue_after_active" },
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, { runtimeMode, interactionMode }),
        Effect.provideService(CarriedMessage, message.runId === undefined ? undefined : { taskId }),
        Effect.asVoid,
        Effect.catch((cause) =>
          Effect.gen(function* () {
            if (yield* isHere) return;
            yield* Effect.logWarning("thread-arrival.message-held", { threadId, messageId, cause });
            yield* hold(thread, messageId, message, taskId);
          }),
        ),
      );
  });

  const finish = Effect.fn("ThreadArrival.finish")(function* (threadId: ThreadId) {
    const row = yield* rowOf(threadId);
    const thread = yield* threads.getThreadShell(threadId);
    if (row != null && row.state_json !== null && row.limits_json !== null && thread !== null) {
      const limits = yield* decodeLimits(row.limits_json);
      const parentId = asReporting(thread).lineage.parentThreadId;
      // Before anything starts here, so that its result finds the parent's record.
      if (parentId !== null && thread.movedFrom !== undefined)
        yield* threads.dispatch({
          type: "thread.family.update",
          commandId: CommandId.make(`command:thread-arrival:${threadId}:parent`),
          threadId: parentId,
          here: limits.here,
          change: {
            type: "child",
            from: thread.movedFrom,
            to: { environmentId: limits.here, threadId, label: "" },
          },
        });
      const state = yield* decodeState(row.state_json);
      const present = new Set((yield* tasks.list()).tasks.map(({ id }) => id));
      for (const task of state.scheduledTasks) {
        const id = ScheduledTaskId.make(
          checkInLeadId(task.id) === null ? `${threadId}:${task.id}` : checkInTaskId(threadId),
        );
        if (present.has(id)) continue;
        yield* arriveTask(task, id, thread, limits).pipe(
          // One task that no longer fits must not keep the rest from arriving.
          Effect.catch((cause) =>
            Effect.logWarning("thread-arrival.task-failed", { threadId, taskId: task.id, cause }),
          ),
        );
      }
      for (const [index, message] of state.queue.entries())
        yield* arriveMessage(thread, message, index, limits);
    }
    yield* sql`DELETE FROM t3_fork_thread_arrivals WHERE thread_id = ${threadId}`;
  });

  const finishing = new Set<ThreadId>();
  const settle: ThreadArrival["Service"]["settle"] = (threadId) => {
    const once = locks.withLock(threadId, finish(threadId));
    return once.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause) || finishing.has(threadId)) return Effect.void;
        finishing.add(threadId);
        return Effect.logWarning("thread-arrival.finish-failed", { threadId, cause }).pipe(
          Effect.andThen(
            once.pipe(
              Effect.sandbox,
              // oxlint-disable-next-line t3code/no-unbounded-retry -- the sender let go of the thread, so nobody else can finish it; at most once a minute, and a restart takes it up again
              Effect.retry(
                Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]),
              ),
              Effect.ignore,
              Effect.ensuring(Effect.sync(() => finishing.delete(threadId))),
              Effect.forkIn(scope),
            ),
          ),
          Effect.asVoid,
        );
      }),
    );
  };

  const sweep = Effect.gen(function* () {
    const rows = yield* sql<{ readonly thread_id: string; readonly updated_at: string }>`
      SELECT thread_id, updated_at FROM t3_fork_thread_arrivals`;
    const before = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, ABANDONED_AFTER));
    for (const row of rows) {
      const threadId = ThreadId.make(row.thread_id);
      if (landing.has(threadId)) continue;
      if (yield* hasThread(threadId)) yield* settle(threadId);
      else if (row.updated_at < before)
        yield* locks.withLock(
          threadId,
          Effect.suspend(() => (landing.has(threadId) ? Effect.void : remove(threadId))),
        );
    }
    yield* sql`
      DELETE FROM t3_fork_moved_leads WHERE thread_id NOT IN (
        SELECT thread_id FROM t3_fork_thread_arrivals
        UNION SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
      )`;
  }).pipe(Effect.ignoreCause({ log: true }));
  yield* forkParked(sweep.pipe(Effect.andThen(Effect.sleep("6 hours")), Effect.forever));

  return ThreadArrival.of({ part, whileLanding, land, settle, sweep });
});

export const layer = Layer.effect(ThreadArrival, make);
