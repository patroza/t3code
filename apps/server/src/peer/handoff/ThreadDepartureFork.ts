/**
 * Fork: the sending half of a move that brings the whole thread. It sends what `t3_thread_import`
 * leaves out ahead of it: everything the user typed, and what makes a lead a lead.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpImportedMessage,
  type OrchestratorMcpImportedSender,
} from "@t3tools/contracts/orchestratorMcp";
import { FamilyMovePlan } from "@t3tools/contracts/familyMoveRpc";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import {
  MAX_IMPORT_PART_MESSAGES,
  type MovedMessage,
  type MovedStatement,
  type MovedThreadState,
  type ThreadImportPartInput,
  type ThreadMoveLeaves,
} from "@t3tools/contracts/threadMoveFork";
import { isLeadThread, isLedByTag, tagsWithoutCopies } from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isSnoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ThreadImportPartTool } from "../../mcp/ThreadImportPartTool.ts";
import { importableContext } from "../../orchestration-v2/importedHistory.ts";
import { childOf } from "../../orchestration-v2/FamilyUpdateFork.ts";
import { cutFirst, isQuestionWake } from "../../orchestration-v2/ThreadMoveGuardFork.ts";
import { latestBriefText, userStatements } from "../../orchestration-v2/LeadBriefStoreFork.ts";
import { isLeadNote, NOTICES } from "../../orchestration-v2/LeadHeardFork.ts";
import {
  alreadyIntentionallyHeld,
  isRestartHeld,
} from "../../orchestration-v2/RestartQueueReleaseFork.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { scheduledTaskThreadMode } from "@t3tools/contracts/scheduledTask";
import { threadPullRequestsOf } from "../../sourceControl/threadPullRequests.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { isPeerTransportFailure } from "../PeerMcpClient.ts";
import * as FamilyLinks from "./FamilyLinksFork.ts";
import {
  familyNote,
  finishedNote,
  isMovedNote,
  type MovedRow,
  withTrueHeading,
} from "./movedNoteFork.ts";

/** One part is one write there. More made other threads there wait noticeably. */
const MAX_PART_BYTES = 256 * 1024;
const MAX_CONTEXT_BYTES = 64 * 1024;
const MAX_PART_RETRIES = 18;
const PAGE = 2_000;
const RECENT_MESSAGES = 2_000;
const RECENT_BYTES = 4 * 1024 * 1024;

/** A lost connection or a restart there is waited out for some minutes; then the move fails plainly. */
export const PartRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/handoff/ThreadDepartureFork/PartRetrySchedule",
  {
    defaultValue: () =>
      Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("20 seconds")]),
  },
);

type UserMessage = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
type SenderOf = (item: UserMessage) => Effect.Effect<OrchestratorMcpImportedSender | undefined>;
type Departing = Extract<OrchestrationV2ThreadHandoff, { readonly state: "departing" }>;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodePlan = Schema.decodeEffect(Schema.fromJsonString(FamilyMovePlan));
const parsed = (json: string | null): unknown => Option.getOrUndefined(decodeJson(json));

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/** T3's own notices that are stored under the user's name; only their id tells. */
export const noticeSender = (
  item: Pick<UserMessage, "messageId">,
): OrchestratorMcpImportedSender | undefined =>
  isSnoozeTellMessageId(item.messageId)
    ? { createdBy: "agent", creationSource: "server" }
    : undefined;

export const partsOf = (
  messages: ReadonlyArray<MovedMessage>,
  from: number,
): ReadonlyArray<{
  readonly from: number;
  readonly messages: ReadonlyArray<MovedMessage>;
}> => {
  const parts: Array<{ from: number; messages: Array<MovedMessage> }> = [];
  let bytes = 0;
  for (let index = from; index < messages.length; index++) {
    const message = messages[index]!;
    const size = Buffer.byteLength(JSON.stringify(message));
    const last = parts.at(-1);
    if (
      last === undefined ||
      last.messages.length === MAX_IMPORT_PART_MESSAGES ||
      bytes + size > MAX_PART_BYTES
    ) {
      parts.push({ from: index, messages: [message] });
      bytes = size;
    } else {
      last.messages.push(message);
      bytes += size;
    }
  }
  return parts;
};

export class ThreadDeparture extends Context.Service<
  ThreadDeparture,
  {
    /**
     * Whether this thread moves whole to that machine. Fails with the reason when it holds
     * something that would otherwise be lost there without a word.
     */
    readonly movesWhole: (
      thread: OrchestrationV2AppThread,
      environmentId: EnvironmentId,
      /**
       * `leaving`: a machine that does not answer is waited for. `confirming`: the thread may be
       * there already, so nothing here can keep it from going any more.
       */
      stage?: "leaving" | "confirming",
    ) => Effect.Effect<boolean, ThreadHandoffError>;
    readonly leaves: (
      threadId: ThreadId,
      cwd: string | undefined,
    ) => Effect.Effect<ThreadMoveLeaves>;
    /**
     * The reports a move carries, with what the agent has to know of the move itself: that it is
     * over, when the agent asked for it, and where the threads under it are.
     */
    readonly tell: (
      thread: OrchestrationV2AppThread,
      handoff: Departing,
      reports: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>>;
    /** Sends everything but the thread. `quiet`: nothing there needs a first turn to go on. */
    readonly send: (input: {
      readonly thread: OrchestrationV2AppThread;
      readonly handoff: Departing;
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      /** What an ordinary move would send, oldest first. */
      readonly recent: ReadonlyArray<OrchestratorMcpImportedMessage>;
      readonly reports: ReadonlyArray<string>;
      readonly senderOf: SenderOf;
    }) => Effect.Effect<
      {
        readonly quiet: boolean;
        /** Names what was sent, for the import to rely on. */
        readonly partsDigest: string;
      },
      OrchestratorMcpFailure
    >;
    /** The move failed for good, so what was sent ahead goes there. */
    readonly giveUp: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      threadId: ThreadId,
      handoff: Pick<Departing, "handoffId" | "environmentId">,
    ) => Effect.Effect<void>;
    /** Empties the queue of the copy left behind and tells its parent and children where it went. */
    readonly left: (threadId: ThreadId) => Effect.Effect<void>;
    /** The tasks the copy left behind goes on following, so a move does not wait for them. */
    readonly followed: FamilyLinks.FamilyLinks["Service"]["followed"];
    /** The task ids whose completion delivery is relayed structurally by FamilyLinks. */
    readonly relayedTasks: FamilyLinks.FamilyLinks["Service"]["relayedTaskIds"];
    /** Whether the user stopped the family's move while this thread was being asked to leave. */
    readonly isStopped: (threadId: ThreadId, family: string) => Effect.Effect<boolean>;
    /** Whether the whole family is quiet and it is this thread's turn to leave. */
    readonly isNext: (threadId: ThreadId, family: string) => Effect.Effect<boolean>;
  }
>()("t3/peer/handoff/ThreadDepartureFork/ThreadDeparture") {}

const unreadable = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "This thread could not be read to move it. Try again.",
  });

const refused = (message: string) => new ThreadHandoffError({ reason: "refused", message });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const processes = yield* VcsProcess.VcsProcess;
  const crypto = yield* Digest.Digest;
  const retry = yield* PartRetrySchedule;
  const family = yield* FamilyLinks.FamilyLinks;

  const queuedRuns = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const place = (run: OrchestrationV2Run) => run.queuePosition ?? run.ordinal;
    return cutFirst(runs.toSorted((left, right) => place(left) - place(right)));
  });
  const tasksOf = (threadId: ThreadId) =>
    Effect.map(tasks.list(), (listed) =>
      listed.tasks.filter(
        (task) => task.threadId === threadId && scheduledTaskThreadMode(task) !== "new_thread",
      ),
    );
  const openCards = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { runtimeRequests, turnItems } = yield* threads.getThreadRecords(
      threadId,
      ["runtimeRequests", "turnItems"],
      {
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["user_input_request"],
        turnItemStatuses: ["waiting"],
      },
    );
    return runtimeRequests.flatMap((request) => {
      if (request.responseCapability.type !== "message") return [];
      const item = turnItems.find(
        (candidate) =>
          candidate.type === "user_input_request" && candidate.requestId === request.id,
      );
      return item === undefined ? [] : [{ request, item }];
    });
  });

  const movesWhole: ThreadDeparture["Service"]["movesWhole"] = Effect.fn(
    "ThreadDeparture.movesWhole",
  )(function* (thread, environmentId, stage) {
    const peer = yield* links.resolve(environmentId).pipe(
      Effect.mapError(
        (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
      ),
      Effect.retry({ schedule: retry, times: stage === undefined ? 0 : MAX_PART_RETRIES }),
    );
    const queued = yield* queuedRuns(thread.id).pipe(Effect.orElseSucceed(() => []));
    if (peer.capabilities.wholeThreadImport !== true) {
      const [cards, scheduled] = yield* Effect.all([
        openCards(thread.id).pipe(Effect.orElseSucceed(() => [])),
        tasksOf(thread.id).pipe(Effect.orElseSucceed(() => [])),
      ]);
      if (isLeadThread(thread) || cards.length > 0 || scheduled.length > 0) {
        return yield* refused(
          `Update T3 Code on ${peer.link.label} first. Its version would lose parts of this thread.`,
        );
      }
      return false;
    }
    if (stage === "confirming") return true;
    // A machine without family moves would start a message on hold.
    if (peer.capabilities.familyMove !== true && queued.some(alreadyIntentionallyHeld)) {
      return yield* refused(
        "A queued message is on hold. Send or remove it, then move the thread.",
      );
    }
    const messages = yield* threads
      .getMessagesById(
        thread.id,
        queued.map((run) => run.userMessageId),
      )
      .pipe(Effect.orElseSucceed(() => new Map()));
    if ([...messages.values()].some((message) => message.attachments.length > 0)) {
      return yield* refused(
        "A queued message has a file, which cannot move. Send or remove it, then move the thread.",
      );
    }
    return true;
  });

  const leaves: ThreadDeparture["Service"]["leaves"] = Effect.fn("ThreadDeparture.leaves")(
    function* (threadId, cwd) {
      // As an ordinary move picks them, except that all the user typed goes along.
      const [counted] = yield* sql<{ readonly older: number; readonly attachments: number }>`
        WITH shown AS (
          SELECT message_id, created_at,
            length(CAST(json_extract(payload_json, '$.text') AS BLOB)) AS bytes,
            role = 'user' AND json_extract(payload_json, '$.createdBy') = 'user'
              AND json_extract(payload_json, '$.scheduledTaskId') IS NULL AS typed
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId} AND role IN ('user', 'assistant')
            AND trim(json_extract(payload_json, '$.text')) <> ''
        ),
        placed AS (
          SELECT typed,
            ROW_NUMBER() OVER (ORDER BY created_at DESC, message_id DESC) AS place,
            SUM(bytes) OVER (ORDER BY created_at DESC, message_id DESC) AS total
          FROM shown
        )
        SELECT
          (SELECT COUNT(*) FROM placed
            WHERE NOT typed AND (place > ${RECENT_MESSAGES} OR total > ${RECENT_BYTES})) AS older,
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages
            WHERE thread_id = ${threadId}
              AND json_array_length(payload_json, '$.attachments') > 0
          ) AS attachments`.pipe(
        NodeSqliteClient.readOnly,
        Effect.tapError((cause) => Effect.logWarning("Could not count what a move leaves", cause)),
        Effect.orElseSucceed(() => []),
      );
      const ignored =
        cwd === undefined
          ? ""
          : yield* processes
              .run({
                operation: "ThreadDeparture.ignoredFiles",
                command: "git",
                cwd,
                args: [
                  "ls-files",
                  "--others",
                  "--ignored",
                  "--exclude-standard",
                  "--directory",
                  "-z",
                ],
                timeoutMs: 5_000,
                maxOutputBytes: 4_096,
                outputMode: "truncate",
              })
              .pipe(
                Effect.map((result) => result.stdout),
                Effect.orElseSucceed(() => ""),
              );
      return {
        olderMessages: counted?.older ?? 0,
        ignoredFiles: ignored !== "",
        attachments: counted?.attachments === 1,
      };
    },
  );

  const tell: ThreadDeparture["Service"]["tell"] = Effect.fn("ThreadDeparture.tell")(
    function* (thread, handoff, reports) {
      const { subagents, turnItems } = yield* threads.getThreadRecords(
        thread.id,
        ["subagents", "turnItems"],
        { turnItemTypes: ["handoff_request"] },
      );
      const [found] = yield* sql<{ readonly plan_json: string }>`
        SELECT plan_json FROM t3_fork_family_moves WHERE id = ${handoff.family ?? null}`;
      if (found !== undefined) {
        const plan = yield* decodePlan(found.plan_json);
        const self = plan.threads.find(({ threadId }) => threadId === thread.id);
        if (self !== undefined) {
          const rows = yield* sql<MovedRow & { readonly thread_id: ThreadId }>`
            SELECT thread_id, state, to_thread_id FROM t3_fork_family_move_threads
            WHERE move_id = ${plan.id}`;
          const listed = new Set(plan.threads.map(({ threadId }) => threadId));
          const leftOut = new Map(
            subagents.flatMap((task) => {
              const child = childOf(task, self.environmentId);
              // One that is there already can be of this move, under its new id.
              return child === null ||
                listed.has(child.threadId) ||
                child.environmentId === plan.destination.environmentId
                ? []
                : [
                    [
                      child.threadId,
                      {
                        ...child,
                        title: task.title ?? task.remoteChild?.title ?? "Untitled",
                        machine: task.remoteChild?.label ?? self.machine,
                      },
                    ] as const,
                  ];
            }),
          );
          const note = familyNote({
            self,
            plan,
            rows: new Map(rows.map((row) => [row.thread_id, row])),
            leftOut: [...leftOut.values()],
          });
          if (note !== null)
            return [
              ...withTrueHeading(
                reports,
                subagents.some((task) => childOf(task, self.environmentId) === null),
              ),
              note,
            ];
        }
      }
      const isAsked = turnItems.some(
        (item) => item.type === "handoff_request" && item.handoffStatus === "accepted",
      );
      return isAsked ? [...reports, finishedNote(handoff.label)] : reports;
    },
    // A move does not fail for want of a note.
    (effect, _thread, _handoff, reports) =>
      effect.pipe(
        Effect.tapError((cause) => Effect.logWarning("Could not write a move's note", cause)),
        Effect.orElseSucceed(() => reports),
      ),
  );

  /** Every message the thread shows, oldest first, as an ordinary move reads it, without its limit. */
  const shown = Effect.fnUntraced(function* (threadId: ThreadId, senderOf: SenderOf) {
    const newestFirst: Array<{
      readonly messageId: string;
      readonly typed: boolean;
      readonly message: OrchestratorMcpImportedMessage;
    }> = [];
    let beforePosition = Number.POSITIVE_INFINITY;
    for (;;) {
      const page = yield* threads.getTimelinePage(threadId, {
        view: "messages",
        beforePosition,
        limit: PAGE,
      });
      for (const { item } of page.items.toReversed()) {
        if (
          (item.type !== "user_message" && item.type !== "assistant_message") ||
          (item.type === "assistant_message" && item.streaming) ||
          item.text.trim() === ""
        )
          continue;
        const typed = item.type === "user_message" && (yield* senderOf(item)) === undefined;
        const context = item.type === "user_message" ? importableContext(item.context) : undefined;
        newestFirst.push({
          messageId: item.messageId,
          typed,
          message: {
            role: item.type === "user_message" ? "user" : "assistant",
            // Only what the user typed goes along from here on; the rest is compared by its place.
            text: typed ? item.text.slice(0, 200_000) : "",
            createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
            ...(typed && context !== undefined && jsonBytes(context).byteLength <= MAX_CONTEXT_BYTES
              ? { context }
              : {}),
          },
        });
      }
      if (!page.hasEarlier || page.items.length === 0) break;
      beforePosition = page.items[0]!.position;
    }
    return newestFirst.toReversed();
  });

  /** What agents here told the user with `send_to_user`, oldest first. Clients show it as a message. */
  const saidToUser = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<{
      readonly at: string;
      readonly toolName: string | null;
      readonly output: string | null;
    }>`
      SELECT COALESCE(json_extract(item.payload_json, '$.startedAt'), item.updated_at) AS at,
        json_extract(item.payload_json, '$.toolName') AS "toolName",
        item.payload_json -> '$.output' AS output
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
      WHERE item.thread_id = ${threadId} AND item.type = 'dynamic_tool'
        AND item.status = 'completed' AND item.payload_json LIKE '%sentMessage%'
        AND run.status IS NOT 'rolled_back'
      ORDER BY at, item.ordinal`.pipe(NodeSqliteClient.readOnly);
    return rows.flatMap(({ at, toolName, output }): ReadonlyArray<MovedMessage> => {
      const text = sentMessageFromToolItem({ toolName, output: parsed(output) });
      return text === undefined ? [] : [{ role: "assistant", text, createdAt: at, said: true }];
    });
  });

  /** The notes of what the user wrote to threads of this lead, at the time each came in. */
  const heard = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], NOTICES);
    return turnItems
      .filter(isLeadNote)
      .map(({ message, leadHeard, startedAt, updatedAt }): MovedMessage => ({
        role: "user",
        text: message,
        createdAt: DateTime.formatIso(startedAt ?? updatedAt),
        sender: { createdBy: "agent", creationSource: "server" },
        heard: leadHeard,
      }));
  });

  /**
   * All the user typed and was told, and the newest of everything else, oldest first and without
   * a message going twice.
   */
  const history = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly recent: ReadonlyArray<OrchestratorMcpImportedMessage>;
    readonly reports: ReadonlyArray<string>;
    readonly senderOf: SenderOf;
  }) {
    const all = yield* shown(input.threadId, input.senderOf);
    const reports = new Set(input.reports);
    const isReport = (message: OrchestratorMcpImportedMessage) =>
      message.role === "assistant" && message.sender === undefined && reports.has(message.text);
    const ordinary = input.recent.filter((message) => !isReport(message));
    let newest = 0;
    while (newest < ordinary.length && newest < all.length) {
      const sent = ordinary[ordinary.length - 1 - newest]!;
      const here = all[all.length - 1 - newest]!.message;
      if (sent.role !== here.role || sent.createdAt !== here.createdAt) break;
      newest += 1;
    }
    const older = all.slice(0, all.length - newest).filter(({ typed }) => typed);
    // An ordinary move keeps the user's first words even when they are old. They are in `older`.
    const kept = new Set(ordinary.slice(ordinary.length - newest));
    const tail = input.recent.filter((message) => isReport(message) || kept.has(message));
    const newestAt = all.at(-1)?.message.createdAt;
    const entries: Array<{ readonly messageId?: string; readonly message: MovedMessage }> = [];
    const said = [...(yield* saidToUser(input.threadId)), ...(yield* heard(input.threadId))]
      .toSorted((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
      .values();
    let nextSaid = said.next();
    const sayUntil = (at: string | undefined) => {
      while (nextSaid.done !== true && (at === undefined || nextSaid.value.createdAt <= at)) {
        entries.push({ message: nextSaid.value });
        nextSaid = said.next();
      }
    };
    for (const { messageId, message } of older) {
      sayUntil(message.createdAt);
      entries.push({ messageId, message });
    }
    let seen = all.length - newest;
    for (const message of tail) {
      if (isReport(message) && isMovedNote(message.text)) continue;
      if (isReport(message)) {
        // It is dated when it is read. A repeated move has to send the same again.
        entries.push({ message: { ...message, createdAt: newestAt ?? message.createdAt } });
        continue;
      }
      sayUntil(message.createdAt);
      entries.push({ messageId: all[seen++]!.messageId, message });
    }
    sayUntil(undefined);
    // After what the agent said itself, such as that the move still waits for an answer. It is not
    // the agent's own word, or it would count as its last answer.
    for (const text of input.reports)
      if (isMovedNote(text))
        entries.push({
          message: {
            role: "user",
            text,
            createdAt: newestAt ?? input.recent.at(-1)!.createdAt,
            sender: { createdBy: "agent", creationSource: "server" },
          },
        });
    return {
      places: new Map(
        entries.flatMap(({ messageId }, place): Array<[string, number]> =>
          messageId === undefined ? [] : [[messageId, place]],
        ),
      ),
      messages: entries.map(({ messageId, message }) =>
        isSnoozeTellMessageId(messageId) ? { ...message, snoozeNotice: true as const } : message,
      ),
    };
  });

  const readState = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    places: ReadonlyMap<string, number>,
    senderOf: SenderOf,
  ) {
    const queued = yield* queuedRuns(thread.id);
    const messages = yield* threads.getMessagesById(
      thread.id,
      queued.map((run) => run.userMessageId),
    );
    const firstHeld = queued.findIndex(alreadyIntentionallyHeld);
    const queue = yield* Effect.forEach(queued, (run, index) =>
      Effect.gen(function* () {
        const message = messages.get(run.userMessageId);
        // A child that asks is reported from here with its new task, for as long as it asks.
        if (message === undefined || isQuestionWake(message.id)) return [];
        const sender = yield* senderOf({
          ...message,
          messageId: message.id,
          type: "user_message",
        } as never);
        const { notification } = message;
        const context = importableContext(message.context);
        return [
          {
            text: message.text,
            ...(isSnoozeTellMessageId(message.id)
              ? { snoozeNotice: true as const }
              : sender === undefined
                ? {}
                : { sender }),
            ...(context === undefined ? {} : { context }),
            ...(message.followsThreadSelection === true
              ? {}
              : { modelSelection: run.modelSelection }),
            // One only a restart held starts by itself there, but not ahead of one the user holds.
            ...(alreadyIntentionallyHeld(run) ||
            (isRestartHeld(run) && firstHeld !== -1 && firstHeld < index)
              ? { held: true as const }
              : {}),
            // One about a subagent names a thread that stays here.
            ...(notification === undefined || notification.source.kind === "subagent"
              ? {}
              : { notification }),
            runId: run.id,
          },
        ];
      }),
    );
    const lead = isLeadThread(thread)
      ? {
          brief: yield* latestBriefText(thread.id),
          statements: (yield* userStatements(thread.id)).map(
            ({ number, at, text, messageId }): MovedStatement => {
              const place = messageId === null ? undefined : places.get(messageId);
              return place === undefined ? { number, at, text } : { number, at, message: place };
            },
          ),
        }
      : undefined;
    return {
      tags: tagsWithoutCopies(thread).filter((tag) => !isLedByTag(tag)),
      autoSettleDisabledAt: thread.autoSettleDisabledAt ?? null,
      lastVisitedAt: thread.lastVisitedAt,
      leadSince: isLeadThread(thread) ? (thread.leadSince ?? null) : null,
      ...(thread.toolOverrides === undefined ? {} : { toolOverrides: thread.toolOverrides }),
      pullRequests: threadPullRequestsOf(thread),
      issues: thread.issues ?? [],
      ...(lead === undefined ? {} : { lead }),
      cards: (yield* openCards(thread.id)) as MovedThreadState["cards"],
      queue: queue.flat(),
      scheduledTasks: yield* tasksOf(thread.id),
      family: yield* family.pack(thread),
    } satisfies MovedThreadState;
  });

  const stateOf = Effect.fnUntraced(function* (...input: Parameters<typeof readState>) {
    const [{ id }] = input;
    for (;;) {
      const before = yield* family.owed(id);
      const state = yield* readState(...input);
      // A task that ended in between is in one of the two readings only, or in both.
      if ((yield* family.owed(id)) === before) return state;
    }
  });

  const call = (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    input: ThreadImportPartInput,
  ) =>
    forwarding.call(scope, ThreadImportPartTool, environmentId, input).pipe(
      Effect.retry({
        schedule: retry,
        times: MAX_PART_RETRIES,
        while: (failure) =>
          isPeerTransportFailure(failure) || failure.code === "orchestration_error",
      }),
    );

  const send: ThreadDeparture["Service"]["send"] = Effect.fn("ThreadDeparture.send")(function* ({
    thread,
    handoff,
    scope,
    recent,
    reports,
    senderOf,
  }) {
    const { messages, places } = yield* history({
      threadId: thread.id,
      recent,
      reports,
      senderOf,
    }).pipe(Effect.mapError(unreadable));
    const state = yield* stateOf(thread, places, senderOf).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(unreadable),
    );
    const digest = yield* crypto
      .digest(Digest.sha256, jsonBytes(messages))
      .pipe(Effect.map(Hex.encode), Effect.mapError(unreadable));
    const source = {
      environmentId: scope.environmentId,
      threadId: thread.id,
      handoffId: handoff.handoffId,
    };
    const sent = {
      // Moving a family wakes none of it: a turn for every finished thread would cost the user.
      quiet: isLeadThread(thread) || state.queue.length > 0 || handoff.family !== undefined,
      partsDigest: digest,
    };
    const post = (part: ThreadImportPartInput["part"]) =>
      call(scope, handoff.environmentId, { source, part });
    const begun = yield* post({ type: "begin", digest, total: messages.length });
    if (begun.landed) return sent;
    for (const part of partsOf(messages, begun.stored)) {
      const reply = yield* post({ type: "messages", digest, ...part });
      if (reply.landed) return sent;
    }
    yield* post({ type: "state", digest, state });
    return sent;
  });

  const giveUp: ThreadDeparture["Service"]["giveUp"] = (scope, threadId, handoff) =>
    forwarding
      .call(scope, ThreadImportPartTool, handoff.environmentId, {
        source: { environmentId: scope.environmentId, threadId, handoffId: handoff.handoffId },
        part: { type: "discard" },
      })
      .pipe(Effect.timeout("20 seconds"), Effect.ignore, Effect.andThen(family.stayed(threadId)));

  const isAt = (state: "stopping" | "leaving") =>
    Effect.fn("ThreadDeparture.isAt")(
      function* (threadId: ThreadId, move: string) {
        const rows = yield* sql`SELECT 1 FROM t3_fork_family_move_threads
          WHERE move_id = ${move} AND thread_id = ${threadId} AND state = ${state}`;
        return rows.length > 0;
      },
      Effect.orElseSucceed(() => false),
    );

  return ThreadDeparture.of({
    movesWhole,
    leaves,
    tell,
    send,
    giveUp,
    left: family.left,
    followed: family.followed,
    relayedTasks: family.relayedTaskIds,
    isStopped: isAt("stopping"),
    isNext: isAt("leaving"),
  });
});

export const layer = Layer.effect(ThreadDeparture, make);
