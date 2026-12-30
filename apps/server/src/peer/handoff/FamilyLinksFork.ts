/**
 * Fork: parent and child threads keep finding each other when one of them moves. A change goes the
 * way the thread went: to its last known place, and from there on to where it is. So it needs only
 * links that exist already, and each machine can check a claim against what it knows itself.
 */
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChildMoved,
  type FamilyThread,
  FamilyWait,
  ParentMoved,
  type ThreadFamilyInput,
  type ThreadFamilyResult,
} from "@t3tools/contracts/familyLinksFork";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { MovedThreadState } from "@t3tools/contracts/threadMoveFork";
import { LED_BY_TAG_PREFIX, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import { movedTaskId } from "@t3tools/shared/movedThread";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ThreadFamilyTool } from "../../mcp/ThreadFamilyTool.ts";
import { childOf, isChildOf, parentOf } from "../../orchestration-v2/FamilyUpdateFork.ts";
import { REMOTE_DELEGATED_TASK_CONDITION } from "../../orchestration-v2/remoteDelegatedTask.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { remoteQuestionNotice, remoteQuestionPrefix } from "../remoteQuestion.ts";
import { questionsOfTask } from "./familyQuestionsFork.ts";

const LOOK_EVERY = "10 seconds";
/** How often machines are asked whether a relative there has moved. One call per machine. */
const ASK_EVERY_MS = 5 * 60_000;
const SILENT_AFTER_MS = 2 * 60_000;
const WORKING_RETRY_MS = 10_000;
const LONGEST_RETRY_MS = 5 * 60_000;
const MAX_PROMPT_CHARS = 2_000;
const MAX_KEPT_RESULT_CHARS = 4_000;
const MAX_RESULT_CHARS = 100_000;

/** The old copy of a moved parent, which follows the tasks it started until they are done. */
const Relay = Schema.Struct({ type: Schema.Literal("relay") });
const StoredChange = Schema.Union([ParentMoved, ChildMoved, Relay]);
type StoredChange = typeof StoredChange.Type;
const ChangeJson = Schema.fromJsonString(StoredChange);
const encodeChange = Schema.encodeEffect(ChangeJson);
const decodeChange = Schema.decodeEffect(ChangeJson);
const WaitJson = Schema.fromJsonString(FamilyWait);
const encodeWait = Schema.encodeEffect(WaitJson);
const decodeWait = Schema.decodeEffect(WaitJson);

interface Row {
  readonly id: string;
  readonly moved_thread_id: ThreadId;
  readonly environment_id: EnvironmentId;
  readonly thread_id: ThreadId;
  readonly change_json: string;
  readonly state: "prepared" | "waiting" | "done";
  readonly wait_json: string | null;
  readonly attempts: number;
}
type Link = ParentMoved | ChildMoved;
type Tasks = Extract<ThreadFamilyInput["change"], { type: "tasks" }>;
type Reply = ThreadFamilyResult;
const answer = (reply: ThreadFamilyResult): ThreadFamilyResult => reply;

const isOpen = (task: Pick<OrchestrationV2Subagent, "result">) => task.result === null;
/** Its parent has not heard how it went, and no message that waits says so. */
const isOwed = (task: Pick<OrchestrationV2Subagent, "result" | "completionDelivery">) =>
  isOpen(task) || task.completionDelivery?.state === "pending";
const terminal = (
  status: OrchestrationV2Subagent["status"],
): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "failed" || status === "cancelled" || status === "interrupted" ? status : "completed";
const sameThread = (left: FamilyThread, right: FamilyThread) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;
const keyOf = ({ environmentId, threadId }: FamilyThread) => `${environmentId}/${threadId}`;
const isFailure = Schema.is(OrchestratorMcpFailure);
const unstored = (cause: unknown) =>
  isFailure(cause)
    ? cause
    : new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The change could not be stored here yet.",
      });
const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

export class FamilyLinks extends Context.Service<
  FamilyLinks,
  {
    /** What goes along with a thread that leaves. From here on a stop does not lose its links. */
    readonly pack: (
      thread: OrchestrationV2AppThread,
    ) => Effect.Effect<NonNullable<MovedThreadState["family"]>, OrchestratorMcpFailure>;
    /** The tasks the parent still has to hear of. Read before and after its queue, to miss none. */
    readonly owed: (threadId: ThreadId) => Effect.Effect<string, OrchestratorMcpFailure>;
    /** The tasks a move does not have to wait for, as the copy left behind follows them. */
    readonly followed: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
    ) => Effect.Effect<ReadonlySet<string>>;
    /**
     * Tells the relatives of a thread that has left. `clearQueue` runs once its parent here knows,
     * as emptying the queue would otherwise read as its task being cancelled.
     */
    readonly left: (threadId: ThreadId, clearQueue: Effect.Effect<void>) => Effect.Effect<void>;
    /** The move failed, so nothing has to follow. */
    readonly stayed: (threadId: ThreadId) => Effect.Effect<void>;
    /** A change another machine asks for, over the link with this session. */
    readonly receive: (
      sessionId: string,
      input: ThreadFamilyInput,
    ) => Effect.Effect<ThreadFamilyResult, OrchestratorMcpFailure>;
    /** Whether the thread of this task moved. If so, the task names its new place now. */
    readonly childMoved: (
      parentThreadId: ThreadId,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<boolean>;
    /** One look at everything that waits. */
    readonly look: Effect.Effect<void>;
    /** Asks the linked machines whether a relative moved. */
    readonly ask: Effect.Effect<void>;
  }
>()("t3/peer/handoff/FamilyLinksFork/FamilyLinks") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const here = yield* environment.getEnvironmentId;
  const oneLook = yield* Semaphore.make(1);
  const queues = new Map<ThreadId, Effect.Effect<void>>();
  /** When the old copy of a moved parent last spoke, for each parent here. */
  const heard = new Map<ThreadId, number>();
  const startedAt = yield* Clock.currentTimeMillis;

  const shellOf = (threadId: ThreadId) => threads.getThreadShell(threadId);
  const threadOf = (threadId: ThreadId) =>
    Effect.map(threads.getThreadRecords(threadId, []), ({ thread }) => thread);
  const tasksOf = (threadId: ThreadId) =>
    Effect.map(threads.getThreadRecords(threadId, ["subagents"]), ({ subagents }) => subagents);

  const update = (
    threadId: ThreadId,
    change: Extract<
      Parameters<typeof threads.dispatch>[0],
      { readonly type: "thread.family.update" }
    >["change"],
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (at) =>
      threads.dispatch({
        type: "thread.family.update",
        // Each try is a command of its own, or a refusal would be repeated for good.
        commandId: CommandId.make(`server:family:${threadId}:${change.type}:${at}:${nextTry()}`),
        threadId,
        here,
        change,
      }),
    );
  let tries = 0;
  const nextTry = () => (tries += 1);

  const scopeOf = (threadId: ThreadId) =>
    Effect.map(threadOf(threadId), (thread): McpInvocationContext.McpThreadInvocationScope => ({
      environmentId: here,
      requestNamespace: `family:${threadId}`,
      thread: {
        threadId,
        providerSessionId: `family:${threadId}`,
        providerInstanceId: thread.providerInstanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    }));

  /** Asks a linked machine, or says what is in the way. */
  const askPeer = Effect.fn("FamilyLinks.askPeer")(function* (
    as: ThreadId,
    environmentId: EnvironmentId,
    input: ThreadFamilyInput,
  ) {
    const link = Option.getOrUndefined(
      yield* links.get(environmentId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    if (link === undefined) return { reason: "unlinked", machine: environmentId } as FamilyWait;
    const machine = link.label;
    const peer = yield* links.resolve(environmentId).pipe(Effect.option);
    if (Option.isNone(peer)) return { reason: "offline", machine } as FamilyWait;
    if (peer.value.capabilities.familyLinks !== true)
      return { reason: "old", machine } as FamilyWait;
    const scope = yield* scopeOf(as);
    return yield* forwarding.call(scope, ThreadFamilyTool, environmentId, input).pipe(
      Effect.catch((failure) =>
        Effect.succeed<FamilyWait>({
          reason: failure.code === "capability_denied" ? "refused" : "offline",
          machine,
        }),
      ),
    );
  });
  const isWait = (reply: ThreadFamilyResult | FamilyWait): reply is FamilyWait => "reason" in reply;

  /** Applies a change to a thread, here or wherever it went from here. */
  const deliver: (
    as: ThreadId,
    target: FamilyThread,
    change: Link,
  ) => Effect.Effect<Reply, OrchestratorMcpFailure> = Effect.fn("FamilyLinks.deliver")(function* (
    as,
    target,
    change,
  ) {
    const { threadId } = target;
    if (target.environmentId !== here) {
      const reply = yield* askPeer(as, target.environmentId, { threadId, change });
      return answer(isWait(reply) ? { state: "moving", wait: reply } : reply);
    }
    const shell = yield* shellOf(threadId);
    if (shell === null || shell.deletedAt !== null) return answer({ state: "applied" });
    if (shell.handoff?.state === "departing") return answer({ state: "moving" });
    if (shell.handoff?.state === "departed") {
      const { environmentId, label } = shell.handoff;
      const next = { environmentId, threadId: shell.handoff.threadId };
      const reply = yield* deliver(threadId, next, change);
      // Who asks may know of a child that this copy no longer had when it left.
      const to = reply.moved?.[0]?.to ?? { ...next, label, title: shell.title };
      return answer({ ...reply, moved: [{ threadId, to }] });
    }
    if (change.type === "child") {
      yield* update(threadId, change);
      return answer({ state: "applied" });
    }
    const { taskId, ...parent } = change;
    const isHere = change.to.environmentId === here;
    const records = isHere ? yield* tasksOf(change.to.threadId) : [];
    const record =
      records.find(({ id }) => id === taskId) ??
      records.findLast((task) => {
        const child = childOf(task, here);
        return child !== null && sameThread(child, target);
      });
    const applied = yield* update(threadId, {
      ...parent,
      ...(record === undefined ? {} : { taskId: record.id }),
    }).pipe(
      Effect.as(true),
      Effect.catchTags({
        OrchestratorDispatchError: (error) =>
          error.cause === "working" ? Effect.succeed(false) : Effect.fail(error),
      }),
    );
    if (!applied) return answer({ state: "working" });
    // Both are on this machine now, so the parent's record names its thread like any other here.
    if (isHere)
      yield* update(change.to.threadId, {
        type: "child",
        from: target,
        to: { ...target, label: "" },
      });
    return answer({ state: "applied" });
  }, Effect.mapError(unstored));

  const add = Effect.fnUntraced(function* (
    moved: ThreadId,
    target: FamilyThread,
    change: StoredChange,
    state: Row["state"] = "waiting",
  ) {
    const to = change.type === "relay" ? "" : `:${keyOf(change.to)}`;
    const id = `${moved}:${change.type}:${keyOf(target)}${to}`;
    yield* sql`
      INSERT INTO t3_fork_family_updates
        (id, moved_thread_id, environment_id, thread_id, change_json, state, next_at)
      VALUES (${id}, ${moved}, ${target.environmentId}, ${target.threadId},
        ${yield* encodeChange(change)}, ${state}, '')
      ON CONFLICT (id) DO UPDATE SET state = excluded.state, next_at = ''
        WHERE t3_fork_family_updates.state = 'prepared'`;
  });

  /** The newest record of each thread that works for this one, and every open one. */
  const recordsOf = (tasks: ReadonlyArray<OrchestrationV2Subagent>) => {
    const newest = new Map<string, OrchestrationV2Subagent>();
    const kept: Array<OrchestrationV2Subagent> = [];
    for (const task of tasks) {
      const child = childOf(task, here);
      if (child === null) continue;
      if (isOwed(task)) kept.push(task);
      newest.set(keyOf(child), task);
    }
    return [...new Set([...newest.values(), ...kept])];
  };

  const pack: FamilyLinks["Service"]["pack"] = Effect.fn("FamilyLinks.pack")(function* (thread) {
    const { label } = yield* environment.getDescriptor;
    const tasks = yield* Effect.forEach(recordsOf(yield* tasksOf(thread.id)), (task) =>
      Effect.gen(function* () {
        const child = childOf(task, here)!;
        const title =
          task.title ??
          task.remoteChild?.title ??
          (child.environmentId === here ? (yield* shellOf(child.threadId))?.title : undefined);
        const {
          completionDelivery: _delivery,
          workflow: _workflow,
          progress: _progress,
          cancelledRunId: _cancelled,
          remoteResultRunId: _answer,
          modelSelection: _picked,
          ...kept
        } = task;
        const owed = isOwed(task);
        return {
          ...kept,
          ...(owed && !isOpen(task)
            ? { status: "running" as const, completedAt: null }
            : { status: task.status }),
          prompt: task.prompt.slice(0, MAX_PROMPT_CHARS),
          result: owed ? null : (task.result?.slice(0, MAX_KEPT_RESULT_CHARS) ?? null),
          title: title ?? null,
          childThreadId: null,
          remoteChild: {
            ...child,
            label: task.remoteChild?.label ?? label,
            ...(title == null ? {} : { title }),
            ...(owed ? { relayed: true } : {}),
          },
        };
      }),
    );
    const parent = parentOf(thread, here);
    yield* add(
      thread.id,
      { environmentId: here, threadId: thread.id },
      { type: "relay" },
      "prepared",
    );
    return {
      parent:
        parent === null
          ? null
          : {
              ...parent,
              title: thread.delegatedFrom?.title ?? (yield* shellOf(parent.threadId))?.title ?? "",
            },
      leadTag: ledByTagOf(thread),
      tasks,
    };
  }, Effect.mapError(unstored));

  const owed: FamilyLinks["Service"]["owed"] = (threadId) =>
    tasksOf(threadId).pipe(
      Effect.map((tasks) =>
        tasks
          .filter((task) => childOf(task, here) !== null && isOwed(task))
          .map(({ id }) => id)
          .join("\n"),
      ),
      Effect.mapError(unstored),
    );

  const followed: FamilyLinks["Service"]["followed"] = Effect.fn("FamilyLinks.followed")(
    function* (threadId, environmentId) {
      const peer = yield* links.resolve(environmentId);
      if (peer.capabilities.familyLinks !== true) return new Set<string>();
      const tasks = yield* tasksOf(threadId);
      return new Set(
        tasks.flatMap((task) =>
          childOf(task, here) === null
            ? []
            : [task.id, ...(task.childThreadId === null ? [] : [task.childThreadId])],
        ),
      );
    },
    Effect.orElseSucceed(() => new Set<string>()),
  );

  /** Threads here under this lead by its tag alone, of which it keeps no record. */
  const ledHere = (threadId: ThreadId) =>
    Effect.map(
      sql<{ readonly thread_id: ThreadId }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND json_valid(payload_json) AND (
          json_extract(payload_json, '$.delegatedFrom.threadId') = ${threadId}
          OR payload_json LIKE ${`%"${ledByTag(threadId)}"%`}
        )`.pipe(NodeSqliteClient.readOnly),
      (rows) => rows.map((row): FamilyThread => ({ environmentId: here, threadId: row.thread_id })),
    );

  /** Notes who has to hear of a finished move. Doing it again changes nothing. */
  const note = Effect.fn("FamilyLinks.note")(function* (threadId: ThreadId) {
    const thread = yield* threadOf(threadId);
    const { handoff } = thread;
    if (handoff?.state !== "departed") return;
    const from: FamilyThread = { environmentId: here, threadId };
    const at: FamilyThread = { environmentId: handoff.environmentId, threadId: handoff.threadId };
    const children = new Map<
      string,
      readonly [FamilyThread, OrchestrationV2Subagent | undefined]
    >();
    for (const child of yield* ledHere(threadId)) children.set(keyOf(child), [child, undefined]);
    // Those that left before it. Of a thread that only had its tag there is no other record.
    const gone = yield* sql<Row>`
      SELECT * FROM t3_fork_family_updates
      WHERE environment_id = ${here} AND thread_id = ${threadId} AND state = 'done'
        AND change_json LIKE '%"type":"child"%'`;
    for (const row of gone) {
      const change = yield* decodeChange(row.change_json);
      if (change.type !== "child") continue;
      const child = { environmentId: change.to.environmentId, threadId: change.to.threadId };
      children.set(keyOf(child), [child, undefined]);
    }
    for (const task of recordsOf(yield* tasksOf(threadId))) {
      const child = childOf(task, here)!;
      children.set(keyOf(child), [child, task]);
    }
    const parent = parentOf(thread, here);
    // A lead under a lead names it only by its tag, which holds the end of its id.
    const tag = parent === null ? ledByTagOf(thread) : null;
    const leads =
      tag === null
        ? []
        : yield* sql<{ readonly thread_id: ThreadId }>`
            SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
              AND substr(thread_id, -48) = ${tag.slice(LED_BY_TAG_PREFIX.length)}`;
    // A lead can keep a record of a thread that only has its tag.
    const keepers = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_subagents
      WHERE child_thread_id = ${threadId} AND origin = 'app_owned'`;
    const parents = new Map(
      [
        ...(parent === null ? [] : [parent]),
        ...[...leads, ...keepers].map((row): FamilyThread => ({
          environmentId: here,
          threadId: row.thread_id,
        })),
      ].map((one) => [keyOf(one), one]),
    );
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const [child, task] of children.values())
          yield* add(threadId, child, {
            type: "parent",
            from,
            to: { ...at, title: thread.title },
            ...(task === undefined
              ? {}
              : { taskId: NodeId.make(movedTaskId(at.threadId, task.id)) }),
          });
        for (const one of parents.values())
          yield* add(threadId, one, { type: "child", from, to: { ...at, label: handoff.label } });
        yield* add(threadId, from, { type: "relay" });
      }),
    );
    yield* update(threadId, { type: "detach" });
  });

  const left: FamilyLinks["Service"]["left"] = Effect.fn("FamilyLinks.left")(
    function* (threadId, clearQueue) {
      queues.set(threadId, clearQueue);
      yield* note(threadId);
      yield* lookAt(threadId);
    },
    Effect.ignoreCause({ log: true }),
  );

  const stayed: FamilyLinks["Service"]["stayed"] = (threadId) =>
    sql`DELETE FROM t3_fork_family_updates
      WHERE moved_thread_id = ${threadId} AND state = 'prepared'`.pipe(
      Effect.asVoid,
      Effect.ignoreCause({ log: true }),
    );

  const rowsWhere = (threadId: ThreadId | undefined, at: string) => sql<Row>`
    SELECT * FROM t3_fork_family_updates WHERE state = 'waiting' AND next_at <= ${at}
      ${threadId === undefined ? sql`` : sql`AND moved_thread_id = ${threadId}`}
    -- The parent first: emptying the queue waits for it.
    ORDER BY change_json LIKE '%"relay"%', change_json LIKE '%"parent"%', id`;

  const finish = (row: Row) =>
    sql`UPDATE t3_fork_family_updates SET state = 'done', wait_json = NULL WHERE id = ${row.id}`;
  const retry = Effect.fnUntraced(function* (row: Row, wait: FamilyWait | undefined) {
    const now = yield* Clock.currentTimeMillis;
    const delay =
      wait === undefined
        ? WORKING_RETRY_MS
        : Math.min(WORKING_RETRY_MS * 2 ** Math.min(row.attempts, 10), LONGEST_RETRY_MS);
    yield* sql`
      UPDATE t3_fork_family_updates SET attempts = ${wait === undefined ? 0 : row.attempts + 1},
        next_at = ${DateTime.formatIso(DateTime.makeUnsafe(now + delay))},
        wait_json = ${wait === undefined ? null : yield* encodeWait(wait)}
      WHERE id = ${row.id}`;
  });

  /** Stops work the parent cancelled at its new place, as its task here would be. */
  const stopTask = Effect.fnUntraced(function* (threadId: ThreadId, task: OrchestrationV2Subagent) {
    const commandId = CommandId.make(`server:family-cancel:${task.id}`);
    if (task.childThreadId !== null)
      yield* threads.dispatch({
        type: "thread.stop",
        commandId,
        threadId: task.childThreadId,
        stoppedBy: { threadId },
      });
    // Its follower stops it there once the task is cancelled here.
    else
      yield* threads.dispatch({
        type: "delegated_task.remote.complete",
        commandId,
        parentThreadId: threadId,
        taskId: task.id,
        status: "cancelled",
        result: "Cancelled.",
      });
  });

  /** Tells a moved parent how the work it started goes on. True once nothing is left. */
  const relay = Effect.fn("FamilyLinks.relay")(function* (threadId: ThreadId) {
    const { handoff } = yield* threadOf(threadId);
    if (handoff?.state !== "departed") return { done: true };
    const mine = recordsOf(yield* tasksOf(threadId));
    const idThere = (task: OrchestrationV2Subagent) =>
      NodeId.make(movedTaskId(handoff.threadId, task.id));
    const questions = yield* Effect.forEach(mine.filter(isOpen), (task) =>
      Effect.gen(function* () {
        const requestIds =
          task.childThreadId === null
            ? questionsOfTask(task.id)
            : (yield* threads.getThreadRecords(task.childThreadId, ["runtimeRequests"], {
                runtimeRequestStatuses: ["pending"],
              })).runtimeRequests.flatMap(({ id, kind, responseCapability }) =>
                // A card is for the user and blocks nothing.
                kind === "user_input" && responseCapability.type !== "message" ? [id] : [],
              );
        return { taskId: idThere(task), child: childOf(task, here)!, requestIds };
      }),
    );
    const waiting = yield* sql<Row>`
      SELECT * FROM t3_fork_family_updates
      WHERE moved_thread_id = ${threadId} AND change_json LIKE '%"type":"parent"%'`;
    const waits = yield* Effect.forEach(waiting, (row) =>
      Effect.map(
        row.wait_json === null ? Effect.succeed(null) : decodeWait(row.wait_json),
        (wait) => ({
          child: { environmentId: row.environment_id, threadId: row.thread_id },
          wait,
        }),
      ),
    );
    const from: FamilyThread = { environmentId: here, threadId };
    const tell = (reports: Tasks["reports"]) =>
      askPeer(threadId, handoff.environmentId, {
        threadId: handoff.threadId,
        change: { type: "tasks", from, reports, questions, waits },
      });
    const first = yield* tell([]);
    if (isWait(first)) return { done: false, wait: first };
    const wanted = new Set([...(first.open ?? []), ...(first.cancelled ?? [])]);
    for (const task of mine)
      if (isOpen(task) && first.cancelled?.includes(idThere(task))) yield* stopTask(threadId, task);
    const reports = mine.flatMap((task) =>
      task.result === null || !wanted.has(idThere(task))
        ? []
        : [
            {
              taskId: idThere(task),
              status: terminal(task.status),
              result: task.result.slice(0, MAX_RESULT_CHARS),
            },
          ],
    );
    const last = reports.length === 0 ? first : yield* tell(reports);
    if (isWait(last)) return { done: false, wait: last };
    return {
      done:
        last.state === "applied" &&
        (last.open ?? []).length + (last.cancelled ?? []).length === 0 &&
        waiting.every(({ state }) => state === "done"),
    };
  });

  const settleRow = Effect.fn("FamilyLinks.settleRow")(function* (row: Row) {
    const change = yield* decodeChange(row.change_json);
    const owner = row.moved_thread_id;
    const target = { environmentId: row.environment_id, threadId: row.thread_id };
    if (change.type === "relay") {
      const { done, wait } = { wait: undefined, ...(yield* relay(owner)) };
      return yield* done ? finish(row) : retry(row, wait);
    }
    if (change.type === "parent" && change.from.environmentId === here) {
      // Its result goes to the parent it began for, so that one has to have it first.
      const working = (yield* tasksOf(change.from.threadId)).some((task) => {
        const child = childOf(task, here);
        return isOpen(task) && child !== null && sameThread(child, target);
      });
      if (working) return yield* retry(row, undefined);
    }
    const reply = yield* deliver(owner, target, change);
    if (reply.state !== "applied") return yield* retry(row, reply.wait);
    // Both moved, and only this machine knows of both: the child still names the old place.
    const parentAt = change.type === "child" ? reply.moved?.[0]?.to : undefined;
    if (parentAt !== undefined) {
      const { environmentId, threadId, title } = parentAt;
      const child = { environmentId: change.to.environmentId, threadId: change.to.threadId };
      yield* add(owner, child, {
        type: "parent",
        from: target,
        to: { environmentId, threadId, title },
      });
    }
    yield* finish(row);
  });

  const clearQueueOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const clear = queues.get(threadId);
    if (clear === undefined) return;
    const waiting = yield* sql`
      SELECT 1 FROM t3_fork_family_updates WHERE moved_thread_id = ${threadId}
        AND state = 'waiting' AND environment_id = ${here}
        AND change_json LIKE '%"type":"child"%'`;
    if (waiting.length > 0) return;
    queues.delete(threadId);
    yield* clear;
  });

  const lookAt = (threadId?: ThreadId) =>
    oneLook.withPermit(
      Effect.gen(function* () {
        const rows = yield* rowsWhere(threadId, DateTime.formatIso(yield* DateTime.now));
        let previous: string | undefined;
        for (const row of rows) {
          // Nothing of a thread's queue goes before its parent here knows where it went.
          if (previous !== row.moved_thread_id) yield* clearQueueOf(row.moved_thread_id);
          previous = row.moved_thread_id;
          yield* settleRow(row).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("family-links.update-failed", { id: row.id, cause }).pipe(
                Effect.andThen(retry(row, undefined)),
              ),
            ),
          );
        }
        for (const moved of queues.keys()) yield* clearQueueOf(moved);
      }),
    );

  /** Says so on a parent here whose old machine has gone quiet while it still follows a task. */
  const markSilent = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_subagents
      WHERE ${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}
        AND json_extract(payload_json, '$.remoteChild.relayed') = 1
        AND json_type(payload_json, '$.result') = 'null'`.pipe(NodeSqliteClient.readOnly);
    for (const { thread_id: threadId } of rows) {
      if (now - (heard.get(threadId) ?? startedAt) < SILENT_AFTER_MS) continue;
      const thread = yield* threadOf(threadId);
      if (thread.movedFrom === undefined || thread.handoff?.state === "departed") continue;
      const machine = thread.linkOrigin?.label ?? thread.movedFrom.environmentId;
      const waits = (yield* tasksOf(threadId)).flatMap((task) =>
        isOpen(task) && task.remoteChild?.relayed === true
          ? [{ child: childOf(task, here)!, wait: { reason: "offline" as const, machine } }]
          : [],
      );
      yield* update(threadId, { type: "waits", waits });
    }
  });

  const look = Effect.andThen(lookAt(), markSilent).pipe(Effect.ignoreCause({ log: true }));

  /** Where these threads of another machine are now, as that machine says over this one's link. */
  const whereAre = Effect.fnUntraced(function* (
    as: ThreadId,
    environmentId: EnvironmentId,
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    const reply = yield* askPeer(as, environmentId, { change: { type: "where", threadIds } });
    return isWait(reply) ? [] : (reply.moved ?? []);
  });

  const ask = Effect.gen(function* () {
    const linked = new Set((yield* links.list).map(({ environmentId }): string => environmentId));
    if (linked.size === 0) return;
    const asked = new Map<
      EnvironmentId,
      Array<{ readonly owner: ThreadId; readonly there: ThreadId; readonly is: "parent" | "child" }>
    >();
    const put = (
      environmentId: EnvironmentId,
      one: { readonly owner: ThreadId; readonly there: ThreadId; readonly is: "parent" | "child" },
    ) => {
      if (environmentId === here || !linked.has(environmentId)) return;
      const known = asked.get(environmentId);
      if (known === undefined) asked.set(environmentId, [one]);
      else known.push(one);
    };
    const active = sql`thread.deleted_at IS NULL AND thread.archived_at IS NULL
      AND json_extract(thread.payload_json, '$.handoff.state') IS NOT 'departed'`;
    const parents = yield* sql<{
      readonly owner: ThreadId;
      readonly environment: EnvironmentId;
      readonly there: ThreadId;
    }>`
      SELECT thread.thread_id AS owner, thread.payload_json ->> '$.delegatedFrom.environmentId' AS environment,
        thread.payload_json ->> '$.delegatedFrom.threadId' AS there
      FROM orchestration_v2_projection_threads AS thread
      WHERE json_type(thread.payload_json, '$.delegatedFrom') = 'object' AND ${active}`.pipe(
      NodeSqliteClient.readOnly,
    );
    for (const { owner, environment: at, there } of parents)
      put(at, { owner, there, is: "parent" });
    const children = yield* sql<{
      readonly owner: ThreadId;
      readonly environment: EnvironmentId;
      readonly there: ThreadId;
    }>`
      SELECT DISTINCT thread.thread_id AS owner, task.environment, task.there
      FROM (
        SELECT thread_id, payload_json ->> '$.remoteChild.environmentId' AS environment,
          payload_json ->> '$.remoteChild.threadId' AS there
        FROM orchestration_v2_projection_subagents
        WHERE ${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}
      ) AS task
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = task.thread_id
      WHERE ${active}`.pipe(NodeSqliteClient.readOnly);
    for (const { owner, environment: at, there } of children)
      put(at, { owner, there, is: "child" });
    for (const [environmentId, relatives] of asked) {
      const ids = [...new Set(relatives.map(({ there }) => there))];
      for (let start = 0; start < ids.length; start += 500) {
        const moved = yield* whereAre(
          relatives[0]!.owner,
          environmentId,
          ids.slice(start, start + 500),
        );
        for (const { threadId, to } of moved) {
          const from = { environmentId, threadId };
          const at = { environmentId: to.environmentId, threadId: to.threadId };
          for (const { owner, there, is } of relatives) {
            if (there !== threadId) continue;
            const target = { environmentId: here, threadId: owner };
            yield* add(
              owner,
              target,
              is === "parent"
                ? { type: "parent", from, to: { ...at, title: to.title } }
                : { type: "child", from, to: { ...at, label: to.label } },
            );
          }
        }
      }
    }
    // Children that were told of a move from here hear of the next one from here too.
    const told = yield* sql<Row>`
      SELECT * FROM t3_fork_family_updates
      WHERE state = 'done' AND change_json LIKE '%"type":"parent"%'`;
    for (const row of told) {
      const change = yield* decodeChange(row.change_json);
      if (change.type !== "parent" || !linked.has(change.to.environmentId)) continue;
      const [next] = yield* whereAre(row.moved_thread_id, change.to.environmentId, [
        change.to.threadId,
      ]);
      if (next === undefined) continue;
      const { environmentId, threadId, title } = next.to;
      yield* add(
        row.moved_thread_id,
        { environmentId: row.environment_id, threadId: row.thread_id },
        {
          type: "parent",
          from: { environmentId: change.to.environmentId, threadId: change.to.threadId },
          to: { environmentId, threadId, title },
          ...(change.taskId === undefined
            ? {}
            : { taskId: NodeId.make(movedTaskId(threadId, change.taskId)) }),
        },
      );
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  /**
   * A move is believed when this machine holds its result, when the link that asks brought the
   * thread here, or when the machine it began on says so over this machine's own link.
   */
  const reallyMoved = Effect.fn("FamilyLinks.reallyMoved")(function* (
    sessionId: string,
    thread: Pick<OrchestrationV2AppThread, "id" | "linkOrigin">,
    from: FamilyThread,
    to: FamilyThread,
  ) {
    if (thread.linkOrigin?.sessionId === sessionId) return true;
    if (to.environmentId === here) {
      const arrived = yield* shellOf(to.threadId);
      if (arrived?.movedFrom !== undefined && sameThread(arrived.movedFrom, from)) return true;
    }
    if (from.environmentId === here) {
      const handoff = (yield* shellOf(from.threadId))?.handoff;
      return handoff?.state === "departed" && sameThread(handoff, to);
    }
    const said = yield* whereAre(thread.id, from.environmentId, [from.threadId]);
    return said.some((one) => one.threadId === from.threadId && sameThread(one.to, to));
  });

  const receiveTasks = Effect.fn("FamilyLinks.receiveTasks")(function* (
    threadId: ThreadId,
    { reports, questions, waits }: Tasks,
  ) {
    const thread = yield* threadOf(threadId);
    if (thread.handoff?.state === "departing") return answer({ state: "moving" });
    heard.set(threadId, yield* Clock.currentTimeMillis);
    const gone = thread.handoff?.state === "departed" || thread.archivedAt !== null;
    const tasks = new Map((yield* tasksOf(threadId)).map((task) => [task.id, task]));
    const relayed = (id: NodeId) => {
      const task = tasks.get(id);
      return task?.remoteChild?.relayed === true ? task : undefined;
    };
    const say = (
      id: string,
      text: string,
      task: OrchestrationV2Subagent,
      outcome: "completed" | "failed" | "cancelled" | "updated",
      summary: string,
    ) =>
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${id}`),
        threadId,
        messageId: MessageId.make(`message:${id}`),
        text,
        attachments: [],
        notification: {
          source: { kind: "delegated_task", taskIds: [task.id] },
          outcome,
          summary,
          threads: [childOf(task, here)!],
        },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    for (const { taskId, child, requestIds } of questions) {
      const task = relayed(taskId);
      if (task === undefined || !isOpen(task) || gone) continue;
      const prefix = remoteQuestionPrefix(taskId);
      for (const requestId of requestIds)
        yield* say(
          `${prefix}${requestId}`,
          remoteQuestionNotice(taskId, child.environmentId, child.threadId, requestId),
          task,
          "updated",
          "Delegated task has a question",
        );
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["queued"],
      });
      for (const run of runs) {
        const about = `message:${prefix}`;
        if (!run.userMessageId?.startsWith(about)) continue;
        const requestId = RuntimeRequestId.make(run.userMessageId.slice(about.length));
        if (requestIds.includes(requestId)) continue;
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`cancel:${prefix}${requestId}`),
          threadId,
          runId: run.id,
        });
      }
    }
    for (const { taskId, status, result } of reports) {
      const task = relayed(taskId);
      if (task === undefined) continue;
      const name = task.title === null ? taskId : `${taskId} (${task.title})`;
      // First the message, whose id makes it one. A stop before the record only repeats this.
      if (isOpen(task) && !gone)
        yield* say(
          `moved-task-result:${taskId}`,
          `Delegated task ${name} ${status}.\n\n${result}`,
          task,
          status === "interrupted" ? "cancelled" : status,
          `Delegated task ${status}`,
        );
      yield* threads.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`server:moved-task:${taskId}:${status}:${isOpen(task)}`),
        parentThreadId: threadId,
        taskId,
        status,
        result,
        stoppedThere: isOpen(task) ? "ran-out" : "stopped",
        ...(task.remoteChild?.stopCount === undefined
          ? {}
          : { stopCount: task.remoteChild.stopCount }),
      });
    }
    if (waits.length > 0) yield* update(threadId, { type: "waits", waits });
    const after = (yield* tasksOf(threadId)).filter((task) => task.remoteChild?.relayed === true);
    return answer({
      state: "applied",
      open: after.filter(isOpen).map(({ id }) => id),
      cancelled: after
        .filter(
          (task) =>
            (task.status === "cancelled" || task.status === "interrupted") &&
            task.remoteChild?.stoppedThere !== true,
        )
        .map(({ id }) => id),
    });
  });

  const receive: FamilyLinks["Service"]["receive"] = Effect.fn("FamilyLinks.receive")(function* (
    sessionId,
    input,
  ) {
    if (input.change.type === "where") {
      const moved = yield* Effect.forEach(input.change.threadIds, (threadId) =>
        Effect.map(shellOf(threadId), (shell) =>
          shell?.handoff?.state === "departed"
            ? [
                {
                  threadId,
                  to: {
                    environmentId: shell.handoff.environmentId,
                    threadId: shell.handoff.threadId,
                    label: shell.handoff.label,
                    title: shell.title,
                  },
                },
              ]
            : [],
        ),
      );
      return answer({ state: "applied", moved: moved.flat() });
    }
    const { threadId, change } = input;
    if (threadId === undefined) return answer({ state: "refused" });
    const shell = yield* shellOf(threadId);
    if (shell === null) return answer({ state: "applied" });
    const thread = yield* threadOf(threadId);
    if (change.type === "tasks") {
      const own = { environmentId: here, threadId };
      const isIts = thread.movedFrom !== undefined && sameThread(thread.movedFrom, change.from);
      if (!isIts || !(yield* reallyMoved(sessionId, thread, change.from, own)))
        return yield* refused("Only the machine this thread came from can report its tasks.");
      return yield* receiveTasks(threadId, change);
    }
    // Of a copy left behind only the way on is left, and the next machine checks for itself.
    const isRelated =
      thread.handoff?.state === "departed" ||
      (change.type === "parent"
        ? isChildOf(thread, change.from, here) || isChildOf(thread, change.to, here)
        : true);
    if (!isRelated || !(yield* reallyMoved(sessionId, thread, change.from, change.to)))
      return yield* refused(
        "This machine cannot confirm that move, so the thread keeps its links.",
      );
    return yield* deliver(threadId, { environmentId: here, threadId }, change);
  }, Effect.mapError(unstored));

  const childMoved: FamilyLinks["Service"]["childMoved"] = Effect.fn("FamilyLinks.childMoved")(
    function* (parentThreadId, task) {
      const child = childOf(task, here);
      if (child === null || child.environmentId === here) return false;
      const [moved] = yield* whereAre(parentThreadId, child.environmentId, [child.threadId]);
      if (moved === undefined) return false;
      const { environmentId, threadId, label } = moved.to;
      yield* update(parentThreadId, {
        type: "child",
        from: child,
        to: { environmentId, threadId, label },
      });
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  yield* forkParked(
    Effect.gen(function* () {
      // Moves whose end this server did not get to note before it stopped.
      const prepared = yield* sql<{ readonly moved_thread_id: ThreadId }>`
        SELECT DISTINCT moved_thread_id FROM t3_fork_family_updates WHERE state = 'prepared'`;
      yield* Effect.forEach(prepared, (row) => note(row.moved_thread_id), { discard: true });
      let askedAt = Number.NEGATIVE_INFINITY;
      for (;;) {
        yield* look;
        const now = yield* Clock.currentTimeMillis;
        if (now - askedAt >= ASK_EVERY_MS) {
          askedAt = now;
          yield* ask;
        }
        yield* Effect.sleep(LOOK_EVERY);
      }
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  return FamilyLinks.of({ pack, owed, followed, left, stayed, receive, childMoved, look, ask });
});

export const layer = Layer.effect(FamilyLinks, make);
