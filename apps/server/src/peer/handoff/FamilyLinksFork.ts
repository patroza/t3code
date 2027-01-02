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
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type CarriedRun,
  ChildMoved,
  type FamilyChange,
  type FamilyThread,
  type FamilyTrace,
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
import {
  formerLedByTagOf,
  LED_BY_TAG_PREFIX,
  ledByTag,
  ledByTagOf,
  PLACED_HERE_TAG,
} from "@t3tools/shared/leadThreads";
import { movedTaskId, queuedPrefix } from "@t3tools/shared/movedThread";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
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
import {
  childOf,
  familyUpdate,
  isChildOf,
  parentOf,
  keepsParent,
} from "../../orchestration-v2/FamilyUpdateFork.ts";
import { placeOf } from "../../orchestration-v2/LeadOldPlaceFork.ts";
import { importedThreadId } from "../../orchestration-v2/ThreadImportService.ts";
import {
  CUT_MESSAGE_PREFIX,
  cutOf,
  untrueCuts,
} from "../../orchestration-v2/ThreadMoveGuardFork.ts";
import { REMOTE_DELEGATED_TASK_CONDITION } from "../../orchestration-v2/remoteDelegatedTask.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { remoteQuestionNotice, remoteQuestionPrefix } from "../remoteQuestion.ts";
import { makeUnder } from "./FamilyElsewhereFork.ts";
import { arrivedOver } from "./familyLandingFork.ts";
import { noteTaskQuestions, questionsOfTask } from "./familyQuestionsFork.ts";

const LOOK_EVERY = "10 seconds";
/** How often machines are asked whether a relative there has moved. One call per machine. */
const ASK_EVERY_MS = 5 * 60_000;
const SILENT_AFTER_MS = 2 * 60_000;
const WORKING_RETRY_MS = 10_000;
const LONGEST_RETRY_MS = 5 * 60_000;
/** Moves in a row that are followed at once. */
const MAX_STEPS = 8;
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
/** The one message that tells a thread how this task went. */
const resultMessageId = (taskId: string) => MessageId.make(`message:moved-task-result:${taskId}`);
const terminal = (
  status: OrchestrationV2Subagent["status"],
): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "failed" || status === "cancelled" || status === "interrupted" ? status : "completed";
const sameThread = (left: FamilyThread, right: FamilyThread) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;
const keyOf = ({ environmentId, threadId }: FamilyThread) => `${environmentId}/${threadId}`;
/** As whom this server asks a linked machine about one of its threads. */
export const familyScope = (
  here: EnvironmentId,
  thread: Pick<OrchestrationV2AppThread, "id" | "providerInstanceId">,
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: here,
  requestNamespace: `family:${thread.id}`,
  thread: {
    threadId: thread.id,
    providerSessionId: `family:${thread.id}`,
    providerInstanceId: thread.providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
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
    /** The task ids whose completion delivery this machine relays structurally to the moved thread. */
    readonly relayedTaskIds: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
    ) => Effect.Effect<ReadonlySet<NodeId>, OrchestratorMcpFailure>;
    /** Tells the relatives of a thread that has left, and empties the queue it left behind. */
    readonly left: (threadId: ThreadId) => Effect.Effect<void>;
    /** The move failed, so nothing has to follow. */
    readonly stayed: (threadId: ThreadId) => Effect.Effect<void>;
    /** A change another machine asks for, over the link with this session. */
    readonly receive: (
      sessionId: string,
      input: ThreadFamilyInput,
    ) => Effect.Effect<ThreadFamilyResult, OrchestratorMcpFailure>;
    /** Whether the machine `source` names says itself that this thread is on its way here. */
    readonly isLeaving: (
      as: ThreadId,
      source: FamilyThread & { readonly handoffId: string },
    ) => Effect.Effect<boolean>;
    /**
     * Whether a child elsewhere had one of these turns stopped for a move, and goes on with it in
     * another. The task then names that one, which waits there or goes along. Fails while nobody
     * can say, or the task would end with the stopped turn.
     */
    readonly childGoesOn: (
      parentThreadId: ThreadId,
      task: OrchestrationV2Subagent,
      ended: ReadonlyArray<RunId | null | undefined>,
    ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
    /** Whether the thread of this task moved. If so, the task names its new place now. Fails like it. */
    readonly childMoved: (
      parentThreadId: ThreadId,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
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
  const crypto = yield* Digest.Digest;
  const oneLook = yield* Semaphore.make(1);
  const under = yield* makeUnder;
  /** Copies left behind whose queue is still to be emptied. */
  const queues = new Set<ThreadId>();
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
    Effect.map(threadOf(threadId), (thread) => familyScope(here, thread));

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

  const traceHere = Effect.fnUntraced(function* (threadId: ThreadId) {
    const shell = yield* shellOf(threadId);
    if (shell === null) return null;
    const { handoff } = shell;
    const trace: FamilyTrace = {
      threadId,
      title: shell.title,
      ...(shell.movedFrom === undefined ? {} : { from: shell.movedFrom }),
      ...(handoff?.state === "departed"
        ? {
            to: {
              environmentId: handoff.environmentId,
              threadId: handoff.threadId,
              label: handoff.label,
            },
          }
        : handoff?.state === "departing"
          ? {
              leaving: { environmentId: handoff.environmentId, handoffId: handoff.handoffId },
            }
          : {}),
      ...(shell.movedFrom === undefined ? {} : { carried: yield* carriedTo(threadId) }),
      ...(handoff ? { cut: yield* cutIn(threadId, handoff.state === "departed") } : {}),
    };
    return trace;
  });
  /** The turns of a thread that were stopped for its move, by the run that goes on with each. */
  const cutIn = Effect.fnUntraced(function* (threadId: ThreadId, hasLeft: boolean) {
    const rows = yield* sql<{
      readonly to: RunId;
      readonly status: string;
      readonly message: string;
    }>`
      SELECT run_id AS "to", status, payload_json ->> '$.userMessageId' AS message
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND substr(payload_json ->> '$.userMessageId', 1, ${CUT_MESSAGE_PREFIX.length}) = ${CUT_MESSAGE_PREFIX}`.pipe(
      NodeSqliteClient.readOnly,
    );
    const cuts = rows.flatMap(({ to, status, message }) => {
      const cut = cutOf(message);
      // What went along reads as cancelled here. Before that, somebody took it out of the queue.
      return cut === undefined || (status === "cancelled" && !hasLeft) ? [] : [{ ...cut, to }];
    });
    if (cuts.length === 0) return [];
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runIds: cuts.flatMap(({ runId, to }) => [runId, to]),
    });
    const isUntrue = yield* untrueCuts(threads, threadId, runs);
    return cuts.flatMap(({ runId, to }): ReadonlyArray<CarriedRun> =>
      isUntrue(runs.find(({ id }) => id === to)) ? [] : [{ from: runId, to }],
    );
  });
  /** What waited in a thread that came here, by the run it had and the one it became. */
  const carriedTo = Effect.fnUntraced(function* (threadId: ThreadId) {
    const prefix = queuedPrefix(threadId);
    const rows = yield* sql<{ readonly to: RunId; readonly message: string }>`
      SELECT run_id AS "to", payload_json ->> '$.userMessageId' AS message
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND substr(payload_json ->> '$.userMessageId', 1, ${prefix.length}) = ${prefix}`.pipe(
      NodeSqliteClient.readOnly,
    );
    return rows.map(({ to, message }): CarriedRun => ({
      from: RunId.make(message.slice(prefix.length)),
      to,
    }));
  });
  /** What the machine these threads are or were on says of them, over this one's own link. */
  const tracesOf = Effect.fnUntraced(function* (
    as: ThreadId,
    environmentId: EnvironmentId,
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    const reply = yield* askPeer(as, environmentId, { change: { type: "where", threadIds } });
    return isWait(reply) ? reply : (reply.traces ?? []);
  });
  /** Null: that machine has no such thread. */
  const traceOf = Effect.fnUntraced(function* (as: ThreadId, thread: FamilyThread) {
    const { environmentId, threadId } = thread;
    if (environmentId === here) return yield* traceHere(threadId);
    const traces = yield* tracesOf(as, environmentId, [threadId]);
    return "reason" in traces
      ? traces
      : (traces.find((trace) => trace.threadId === threadId) ?? null);
  });

  /**
   * Whether the thread at `at` came from `origin`, in one move or several, as each place it was at
   * says itself. A wait: one of them cannot be asked.
   */
  const cameAllFrom = Effect.fnUntraced(function* (
    as: ThreadId,
    at: FamilyThread,
    origin: FamilyThread,
  ) {
    let place = at;
    for (let step = 0; step < MAX_STEPS; step++) {
      const trace = yield* traceOf(as, place);
      if (trace !== null && "reason" in trace) return trace;
      if (trace?.from === undefined) return false;
      if (sameThread(trace.from, origin)) return true;
      place = trace.from;
    }
    return false;
  });

  /**
   * The runs at `to` of the tasks of this parent that waited in the thread at `from`. Each place it
   * was at since says what came along to it. None: one of them cannot be asked, or is too old.
   */
  const runsThere = Effect.fnUntraced(function* (
    parentId: ThreadId,
    from: FamilyThread,
    to: FamilyThread,
  ) {
    const tasks = (yield* tasksOf(parentId)).filter((task) => {
      const child = childOf(task, here);
      return isOpen(task) && child !== null && sameThread(child, from);
    });
    if (tasks.length === 0) return [];
    let place = to;
    let carried: ReadonlyArray<CarriedRun> | undefined;
    for (let step = 0; step < MAX_STEPS && !sameThread(place, from); step++) {
      const trace = yield* traceOf(parentId, place);
      if (trace === null || "reason" in trace || trace.from === undefined) return [];
      const before = trace.carried ?? [];
      const after = carried;
      carried =
        after === undefined
          ? before
          : before.flatMap((run) => {
              const last = after.find((next) => next.from === run.to);
              return last === undefined ? [] : [{ from: run.from, to: last.to }];
            });
      place = trace.from;
    }
    if (carried === undefined || carried.length === 0) return [];
    const { runs } =
      from.environmentId === here
        ? yield* threads.getThreadRecords(from.threadId, ["runs"], {
            runIds: carried.map((run) => run.from),
          })
        : { runs: [] };
    return tasks.flatMap((task) => {
      const runId =
        task.remoteChild?.runId ?? runs.find((run) => run.delegatedTaskId === task.id)?.id;
      const moved = carried.find((run) => run.from === runId);
      return moved === undefined ? [] : [{ taskId: task.id, runId: moved.to }];
    });
  });

  /** Whether the thread at `to` says that it came from `from`. A wait: nobody there to ask. */
  const cameFrom = Effect.fnUntraced(function* (
    as: ThreadId,
    to: FamilyThread,
    from: FamilyThread,
  ) {
    const trace = yield* traceOf(as, to);
    if (trace !== null && "reason" in trace) return trace;
    return trace?.from !== undefined && sameThread(trace.from, from);
  });

  /**
   * Whether `from` went to `to`, in one move or several. Each step is what the machine it began on
   * says, and this machine has the last word on every thread of its own.
   */
  const wentTo = Effect.fnUntraced(function* (as: ThreadId, from: FamilyThread, to: FamilyThread) {
    let at = from;
    for (let step = 0; step < MAX_STEPS; step++) {
      const trace = yield* traceOf(as, at);
      if (trace !== null && "reason" in trace) return trace;
      if (trace?.to === undefined) return false;
      const next = { environmentId: trace.to.environmentId, threadId: trace.to.threadId };
      if (next.environmentId === here && (yield* cameFrom(as, next, at)) !== true) return false;
      if (sameThread(next, to)) return true;
      at = next;
    }
    return false;
  });

  /** Whether a parent here may get this thread: it knows it, or nobody but the user put it there. */
  const accepts = (
    parent: OrchestrationV2AppThread,
    tasks: ReadonlyArray<OrchestrationV2Subagent>,
    thread: OrchestrationV2AppThread,
  ) => {
    const { linkOrigin, movedFrom } = thread;
    if (linkOrigin === undefined || linkOrigin.adopted === true) return true;
    if (thread.tags?.includes(PLACED_HERE_TAG) === true) return true;
    if (arrivedOver(parent, linkOrigin)) return true;
    return tasks.some((task) => {
      const child = childOf(task, here);
      return (
        child !== null &&
        (sameThread(child, { environmentId: here, threadId: thread.id }) ||
          (movedFrom !== undefined && sameThread(child, movedFrom)))
      );
    });
  };

  const unproven: Effect.Effect<ThreadFamilyResult> = Effect.map(
    environment.getDescriptor,
    ({ label }) => answer({ state: "refused", wait: { reason: "refused", machine: label } }),
  );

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
      // The thread there says so too, or a child's machine could send what the parent does next to
      // any thread. Without a link to ask there, it is noted as a claim, and nothing goes there.
      const { type, from, to } = change;
      const claimed = (yield* tasksOf(threadId)).flatMap(({ remoteChild }) =>
        remoteChild?.claimedFrom !== undefined && sameThread(remoteChild, from)
          ? [remoteChild.claimedFrom]
          : [],
      )[0];
      let isUnproven = false;
      if (from.environmentId !== here) {
        const arrived = yield* cameAllFrom(threadId, to, claimed ?? from);
        if (arrived === false) {
          yield* updateWaits(threadId, [{ child: from, wait: null }]);
          return yield* unproven;
        }
        if (arrived !== true && (arrived.reason !== "unlinked" || to.environmentId === here)) {
          // On this lead's list too, which is where the user looks.
          yield* updateWaits(threadId, [{ child: from, wait: arrived }]);
          return answer({ state: "moving", wait: arrived });
        }
        isUnproven = arrived !== true;
      }
      const runs = isUnproven ? [] : yield* runsThere(threadId, from, to);
      yield* update(threadId, { type, from, to, unproven: isUnproven, runs });
      return answer({ state: "applied" });
    }
    const thread = yield* threadOf(threadId);
    if (!isChildOf(thread, change.from, here)) return answer({ state: "applied" });
    let { to } = change;
    if (to.environmentId === here) {
      const arrived = yield* cameFrom(threadId, to, change.from);
      if (arrived !== true && (yield* wentTo(threadId, change.from, to)) !== true)
        return yield* unproven;
    }
    // The parent may have gone on since.
    for (let step = 0; step < MAX_STEPS && to.environmentId === here; step++) {
      const parent = yield* shellOf(to.threadId);
      if (parent?.handoff?.state !== "departed") break;
      const { environmentId, threadId: next } = parent.handoff;
      to = { environmentId, threadId: next, title: parent.title };
    }
    const isHere = to.environmentId === here;
    const records = isHere ? yield* tasksOf(to.threadId) : [];
    if (isHere && !accepts(yield* threadOf(to.threadId), records, thread)) return yield* unproven;
    const record =
      records.find(({ id }) => id === change.taskId) ??
      records.findLast((task) => {
        const child = childOf(task, here);
        return child !== null && sameThread(child, target);
      });
    // Asked first, as the machine keeps a record of each change it refused.
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
    });
    if (runs.length > 0 && keepsParent({ from: change.from, to }, here))
      return answer({ state: "working" });
    const applied = yield* update(threadId, {
      type: "parent",
      from: change.from,
      to,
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
      yield* update(to.threadId, { type: "child", from: target, to: { ...target, label: "" } });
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

  /**
   * The tasks whose parent has not heard how they went. One can count as told already while its
   * message was never written, as nothing starts in a thread that is leaving.
   */
  const owedOf = Effect.fnUntraced(function* (
    threadId: ThreadId,
    tasks: ReadonlyArray<OrchestrationV2Subagent>,
  ) {
    const doubtful = tasks.filter(
      (task) =>
        !isOpen(task) &&
        (task.completionDelivery?.state === "pending" ||
          task.completionDelivery?.state === "claimed"),
    );
    const told = new Set<string>();
    if (doubtful.length > 0) {
      const messages = yield* sql<{ readonly task: string }>`
        SELECT told.value AS task
        FROM orchestration_v2_projection_messages AS message,
          json_each(message.payload_json, '$.delegatedCompletion.taskIds') AS told
        WHERE message.thread_id = ${threadId} AND message.role = 'user'`.pipe(
        NodeSqliteClient.readOnly,
      );
      for (const { task } of messages) told.add(task);
      const own = yield* threads.getMessagesById(
        threadId,
        doubtful.map(({ id }) => resultMessageId(id)),
      );
      for (const { id } of doubtful) if (own.has(resultMessageId(id))) told.add(id);
    }
    return new Set(
      [...tasks.filter(isOpen), ...doubtful].map(({ id }) => id).filter((id) => !told.has(id)),
    );
  });

  /** The newest record of each thread that works for this one, and every one that is owed. */
  const recordsOf = (tasks: ReadonlyArray<OrchestrationV2Subagent>, owed: ReadonlySet<NodeId>) => {
    const newest = new Map<string, OrchestrationV2Subagent>();
    const kept: Array<OrchestrationV2Subagent> = [];
    for (const task of tasks) {
      const child = childOf(task, here);
      if (child === null) continue;
      if (owed.has(task.id)) kept.push(task);
      newest.set(keyOf(child), task);
    }
    return [...new Set([...newest.values(), ...kept])];
  };

  const pack: FamilyLinks["Service"]["pack"] = Effect.fn("FamilyLinks.pack")(function* (thread) {
    const { label } = yield* environment.getDescriptor;
    const all = yield* tasksOf(thread.id);
    const owing = yield* owedOf(thread.id, all);
    const tasks = yield* Effect.forEach(recordsOf(all, owing), (task) =>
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
        const owed = owing.has(task.id);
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
            ...(task.remoteChild?.claimedFrom === undefined
              ? {}
              : { claimedFrom: task.remoteChild.claimedFrom }),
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
      leadTag: ledByTagOf(thread) ?? formerLedByTagOf(thread),
      place: placeOf(thread),
      tasks,
    };
  }, Effect.mapError(unstored));

  const owed: FamilyLinks["Service"]["owed"] = Effect.fn("FamilyLinks.owed")(function* (threadId) {
    const tasks = (yield* tasksOf(threadId)).filter((task) => childOf(task, here) !== null);
    return [...(yield* owedOf(threadId, tasks))].join("\n");
  }, Effect.mapError(unstored));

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

  const relayedTaskIds: FamilyLinks["Service"]["relayedTaskIds"] = Effect.fn(
    "FamilyLinks.relayedTaskIds",
  )(function* (threadId, _environmentId) {
    const pendingRelay = yield* sql<{ readonly id: number }>`
      SELECT id FROM t3_fork_family_updates
      WHERE moved_thread_id = ${threadId}
        AND state IN ('prepared', 'waiting')
        AND change_json LIKE '%"type":"relay"%'
      LIMIT 1`.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
    );
    if (!pendingRelay) return new Set<NodeId>();
    const tasks = yield* tasksOf(threadId);
    return new Set(tasks.flatMap((task) => (childOf(task, here) === null ? [] : [task.id])));
  }, Effect.mapError(unstored));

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
    const tasks = yield* tasksOf(threadId);
    for (const task of recordsOf(tasks, new Set(tasks.filter(isOpen).map(({ id }) => id)))) {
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
        for (const { id } of gone) yield* sql`DELETE FROM t3_fork_family_updates WHERE id = ${id}`;
      }),
    );
    yield* update(threadId, { type: "detach" });
  });

  const left: FamilyLinks["Service"]["left"] = Effect.fn("FamilyLinks.left")(
    function* (threadId) {
      queues.add(threadId);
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

  const drop = (row: Row) => sql`DELETE FROM t3_fork_family_updates WHERE id = ${row.id}`;
  /** Keeps a row only while it is the one thing that tells of a move. */
  const finish = Effect.fnUntraced(function* (row: Row, change: StoredChange) {
    const isHere = row.environment_id === here;
    // A thread that names its parent, or a parent that keeps a record, asks for itself.
    const isKept =
      change.type === "parent"
        ? !isHere ||
          (yield* shellOf(row.thread_id).pipe(
            Effect.map(
              (shell) =>
                shell !== null && shell.deletedAt === null && parentOf(shell, here) === null,
            ),
          ))
        : change.type === "child" &&
          isHere &&
          !(yield* tasksOf(row.thread_id)).some((task) => {
            const child = childOf(task, here);
            return child !== null && sameThread(child, change.to);
          });
    if (!isKept) return yield* drop(row);
    yield* sql`
      UPDATE t3_fork_family_updates SET state = 'done', wait_json = NULL WHERE id = ${row.id}`;
  });
  const retry = Effect.fnUntraced(function* (row: Row, wait: FamilyWait | undefined) {
    // It is looked at each time anyway, so there is nothing to write down.
    if (wait === undefined && row.attempts === 0 && row.wait_json === null) return;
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
    const mine = (yield* tasksOf(threadId)).filter((task) => childOf(task, here) !== null);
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
    const stillOpen = new Set([...(last.open ?? []), ...(last.cancelled ?? [])]);
    let ackedAll = true;
    if (last.state === "applied") {
      for (const task of mine) {
        if (
          task.completedAt !== null &&
          task.result !== null &&
          (task.completionDelivery?.state === "pending" ||
            task.completionDelivery?.state === "claimed") &&
          !stillOpen.has(idThere(task))
        ) {
          const ack = yield* threads
            .dispatch({
              type: "delegated_task.completion-delivery.acknowledge",
              commandId: CommandId.make(
                `command:family-relay:ack:${task.id}:${task.completedAt.epochMilliseconds}`,
              ),
              parentThreadId: threadId,
              taskId: task.id,
              observedByRunId: task.runId,
            })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("FamilyLinks.relay failed to acknowledge relayed task", {
                  threadId,
                  taskId: task.id,
                  cause,
                }),
              ),
              Effect.result,
            );
          if (ack._tag === "Failure") ackedAll = false;
        }
      }
    }
    const known = new Set(mine.map(idThere));
    return {
      done:
        ackedAll &&
        last.state === "applied" &&
        ![...stillOpen].some((id) => known.has(id)) &&
        waiting.every(({ state }) => state === "done"),
    };
  });

  const settleRow = Effect.fn("FamilyLinks.settleRow")(function* (row: Row) {
    const change = yield* decodeChange(row.change_json);
    const owner = row.moved_thread_id;
    const target = { environmentId: row.environment_id, threadId: row.thread_id };
    if (change.type === "relay") {
      const { done, wait } = { wait: undefined, ...(yield* relay(owner)) };
      return yield* done ? drop(row) : retry(row, wait);
    }
    if (change.type === "parent" && change.from.environmentId === here) {
      // Its result goes to the parent it began for, so that one has to have it first.
      const working = (yield* tasksOf(change.from.threadId)).some((task) => {
        const child = childOf(task, here);
        // One it follows by its run elsewhere is not mixed up with what the new parent asks.
        return (
          isOpen(task) &&
          task.remoteChild?.runId === undefined &&
          child !== null &&
          sameThread(child, target)
        );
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
    yield* finish(row, change);
  });

  /** Once its parent here knows, as an emptied queue would otherwise read as its task cancelled. */
  const clearQueueOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!queues.has(threadId)) return;
    const waiting = yield* sql`
      SELECT 1 FROM t3_fork_family_updates WHERE moved_thread_id = ${threadId}
        AND (state = 'prepared' OR (state = 'waiting' AND environment_id = ${here}
          AND change_json LIKE '%"type":"child"%'))`;
    if (waiting.length > 0) return;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const { id: runId } of runs)
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`command:handoff:${threadId}:queue-moved:${runId}`),
        threadId,
        runId,
      });
    queues.delete(threadId);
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
        for (const moved of queues) yield* clearQueueOf(moved);
      }),
    );

  type Waits = Extract<FamilyChange, { type: "waits" }>["waits"];
  const updateWaits = Effect.fnUntraced(function* (threadId: ThreadId, waits: Waits) {
    if (waits.length === 0) return;
    const { thread, subagents } = yield* threads.getThreadRecords(threadId, ["subagents"]);
    const change = { type: "waits" as const, waits };
    const records = { thread, subagents, runs: [], turnItems: [] };
    if (familyUpdate(records, change, here, yield* DateTime.now).length > 0)
      yield* update(threadId, change);
  });

  /** Tells a thread that moved here what its own agents would be woken for. */
  const say = (
    threadId: ThreadId,
    task: OrchestrationV2Subagent,
    message: {
      readonly id: string;
      readonly text: string;
      readonly outcome: "completed" | "failed" | "cancelled" | "updated";
      readonly summary: string;
    },
  ) =>
    threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${message.id}`),
      threadId,
      messageId: MessageId.make(`message:${message.id}`),
      text: message.text,
      attachments: [],
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id] },
        outcome: message.outcome,
        summary: message.summary,
        threads: [childOf(task, here)!],
      },
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  /** The message's id makes it one, however often this runs. */
  const sayResult = (
    threadId: ThreadId,
    task: OrchestrationV2Subagent,
    status: ReturnType<typeof terminal>,
    result: string,
  ) =>
    say(threadId, task, {
      id: `moved-task-result:${task.id}`,
      text: `Delegated task ${task.title === null ? task.id : `${task.id} (${task.title})`} ${status}.\n\n${result}`,
      outcome: status === "interrupted" ? "cancelled" : status,
      summary: `Delegated task ${status}`,
    });

  /** Results for a thread that has had no turn here yet, which an ordinary wake would need. */
  const tellRunless = Effect.gen(function* () {
    const rows = yield* sql<{ readonly thread_id: ThreadId; readonly subagent_id: string }>`
      SELECT task.thread_id, task.subagent_id
      FROM orchestration_v2_projection_subagents AS task
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = task.thread_id
      WHERE task.completion_delivery_state = 'pending' AND task.run_id IS NULL
        AND task.status IN ('completed', 'failed', 'cancelled', 'interrupted')
        AND json_type(thread.payload_json, '$.movedFrom') = 'object'
        AND json_extract(thread.payload_json, '$.handoff.state') IS NOT 'departed'
        AND json_extract(thread.payload_json, '$.handoff.state') IS NOT 'departing'`.pipe(
      NodeSqliteClient.readOnly,
    );
    for (const { thread_id: threadId, subagent_id: taskId } of rows) {
      const { thread, subagents } = yield* threads.getThreadRecords(threadId, ["subagents"], {
        subagentIds: [NodeId.make(taskId)],
      });
      const [task] = subagents;
      if (task === undefined || task.result === null) continue;
      if (thread.archivedAt === null && thread.deletedAt === null)
        yield* sayResult(
          threadId,
          task,
          terminal(task.status),
          task.result.slice(0, MAX_RESULT_CHARS),
        );
      yield* threads.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make(`server:moved-task-told:${taskId}`),
        parentThreadId: threadId,
        taskId: task.id,
      });
    }
  });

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
      yield* updateWaits(threadId, waits);
    }
  });

  const look = Effect.forEach([lookAt(), tellRunless, markSilent], (step) =>
    Effect.ignoreCause(step, { log: true }),
  ).pipe(Effect.asVoid);

  /** Asks the places children are said to have moved to, now that some may be linked. */
  const settleClaims = Effect.gen(function* () {
    const rows = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_subagents
      WHERE ${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}
        AND json_type(payload_json, '$.remoteChild.claimedFrom') = 'object'`.pipe(
      NodeSqliteClient.readOnly,
    );
    for (const { thread_id: owner } of rows) {
      if ((yield* threadOf(owner)).handoff?.state === "departed") continue;
      const claims = new Map(
        (yield* tasksOf(owner)).flatMap(({ remoteChild }) =>
          remoteChild?.claimedFrom === undefined
            ? []
            : [[keyOf(remoteChild), [remoteChild, remoteChild.claimedFrom]] as const],
        ),
      );
      for (const [{ environmentId, threadId }, origin] of claims.values()) {
        const child = { environmentId, threadId };
        const isTrue = yield* cameAllFrom(owner, child, origin);
        if (typeof isTrue === "boolean") yield* update(owner, { type: "origin", child, isTrue });
        else if (isTrue.reason !== "unlinked") yield* updateWaits(owner, [{ child, wait: isTrue }]);
      }
    }
  });

  const ask = Effect.gen(function* () {
    const linked = new Set((yield* links.list).map(({ environmentId }): string => environmentId));
    if (linked.size === 0) return;
    interface Relative {
      readonly owner: ThreadId;
      readonly there: ThreadId;
      readonly is: "parent" | "child";
      /** A child that heard of the last move from here hears of the next one from here too. */
      readonly told?: { readonly row: Row; readonly taskId: NodeId | undefined };
    }
    const asked = new Map<EnvironmentId, Array<Relative>>();
    const put = (environmentId: EnvironmentId, one: Relative) => {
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
    yield* Effect.ignoreCause(settleClaims, { log: true });
    const told = yield* sql<Row>`
      SELECT * FROM t3_fork_family_updates
      WHERE state = 'done' AND change_json LIKE '%"type":"parent"%'`;
    for (const row of told) {
      const change = yield* decodeChange(row.change_json);
      if (change.type !== "parent") continue;
      // Without a link nobody here will ever know more.
      if (!linked.has(change.to.environmentId)) yield* drop(row);
      else
        put(change.to.environmentId, {
          owner: row.moved_thread_id,
          there: change.to.threadId,
          is: "parent",
          told: { row, taskId: change.taskId },
        });
    }
    for (const [environmentId, relatives] of asked) {
      const ids = [...new Set(relatives.map(({ there }) => there))];
      for (let start = 0; start < ids.length; start += 500) {
        const traces = yield* tracesOf(
          relatives[0]!.owner,
          environmentId,
          ids.slice(start, start + 500),
        );
        if ("reason" in traces) break;
        for (const { threadId, title, to } of traces) {
          if (to === undefined) continue;
          const from = { environmentId, threadId };
          const at = { environmentId: to.environmentId, threadId: to.threadId };
          for (const { owner, there, is, told } of relatives) {
            if (there !== threadId) continue;
            const target =
              told === undefined
                ? { environmentId: here, threadId: owner }
                : { environmentId: told.row.environment_id, threadId: told.row.thread_id };
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* add(
                  owner,
                  target,
                  is === "child"
                    ? { type: "child", from, to: { ...at, label: to.label } }
                    : {
                        type: "parent",
                        from,
                        to: { ...at, title },
                        ...(told?.taskId === undefined
                          ? {}
                          : { taskId: NodeId.make(movedTaskId(at.threadId, told.taskId)) }),
                      },
                );
                if (told !== undefined) yield* drop(told.row);
              }),
            );
          }
        }
      }
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  /**
   * Whether a claim that the parent or a child of this thread moved is to be believed. This
   * machine's own records come first, then what the machine it began on says over this one's link.
   * Only when that one cannot be asked, the link that brought the thread is believed, for places
   * elsewhere and until the user here decided about the thread.
   */
  const isProven = Effect.fn("FamilyLinks.isProven")(function* (
    sessionId: string,
    thread: OrchestrationV2AppThread,
    { type, from, to }: Link,
  ) {
    const brought =
      thread.linkOrigin?.sessionId === sessionId &&
      thread.linkOrigin.adopted !== true &&
      thread.tags?.includes(PLACED_HERE_TAG) !== true;
    // A tag names a lead without its machine, so another one could have a thread of that name.
    if (
      type === "parent" &&
      from.environmentId !== here &&
      !brought &&
      parentOf(thread, here) === null &&
      (ledByTagOf(thread) ?? formerLedByTagOf(thread)) !== null
    )
      return false;
    const went = yield* wentTo(thread.id, from, to);
    if (went === true || went === false) return went;
    if (to.environmentId === here && (yield* cameFrom(thread.id, to, from)) !== true) return false;
    return brought;
  });

  const receiveTasks = Effect.fn("FamilyLinks.receiveTasks")(function* (
    threadId: ThreadId,
    { reports, questions, waits }: Tasks,
    thread: OrchestrationV2AppThread,
  ) {
    if (thread.handoff?.state === "departing") return answer({ state: "moving" });
    heard.set(threadId, yield* Clock.currentTimeMillis);
    const gone = thread.handoff?.state === "departed" || thread.archivedAt !== null;
    const tasks = new Map((yield* tasksOf(threadId)).map((task) => [task.id, task]));
    const relayed = (id: NodeId) => {
      const task = tasks.get(id);
      return task?.remoteChild?.relayed === true ? task : undefined;
    };
    for (const { taskId, child, requestIds } of questions) {
      const task = relayed(taskId);
      if (task === undefined || !isOpen(task)) continue;
      // Only of the thread this task is about, or an answer could go to any other.
      if (!sameThread(child, childOf(task, here)!)) continue;
      // Where this copy went, or will go, has to hear of it too.
      noteTaskQuestions(taskId, requestIds);
      if (gone) continue;
      const prefix = remoteQuestionPrefix(taskId);
      for (const requestId of requestIds)
        yield* say(threadId, task, {
          id: `${prefix}${requestId}`,
          text: remoteQuestionNotice(taskId, child.environmentId, child.threadId, requestId),
          outcome: "updated",
          summary: "Delegated task has a question",
        });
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
      noteTaskQuestions(taskId, []);
      // First the message. A stop before the record only repeats this.
      if (isOpen(task) && !gone) yield* sayResult(threadId, task, status, result);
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
    yield* updateWaits(threadId, waits);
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
      const traces = yield* Effect.forEach(input.change.threadIds, traceHere);
      return answer({
        state: "applied",
        traces: traces.filter((trace) => trace !== null),
        ...(input.change.under === undefined ? {} : { under: yield* under(input.change.under) }),
      });
    }
    const { threadId, change } = input;
    // What the user said is LeadHears' to take.
    if (threadId === undefined || change.type === "said") return answer({ state: "refused" });
    const shell = yield* shellOf(threadId);
    if (shell === null) return answer({ state: "applied" });
    const thread = yield* threadOf(threadId);
    if (change.type === "tasks") {
      const own = { environmentId: here, threadId };
      const isIts = thread.movedFrom !== undefined && sameThread(thread.movedFrom, change.from);
      // The old copy goes on reporting what it began, also once the user took the thread over.
      if (
        !isIts ||
        (thread.linkOrigin?.sessionId !== sessionId &&
          (yield* wentTo(threadId, change.from, own)) !== true)
      )
        return yield* refused("Only the machine this thread came from can report its tasks.");
      return yield* receiveTasks(threadId, change, thread);
    }
    const isLeft = thread.handoff?.state === "departed";
    // Nothing to change: it has that parent already, or the user has given it another one.
    if (change.type === "parent" && !isLeft && !isChildOf(thread, change.from, here))
      return answer({ state: "applied" });
    // Of a copy left behind only the way on is left, and the next machine checks for itself.
    if (!(yield* isProven(sessionId, thread, change)))
      return yield* refused(
        "This machine cannot confirm that move, so the thread keeps its links.",
      );
    const reply = yield* deliver(threadId, { environmentId: here, threadId }, change);
    return reply.state === "refused"
      ? yield* refused("This machine cannot confirm that move, so the thread keeps its links.")
      : reply;
  }, Effect.mapError(unstored));

  const isLeaving: FamilyLinks["Service"]["isLeaving"] = Effect.fn("FamilyLinks.isLeaving")(
    function* (as, source) {
      const trace = yield* traceOf(as, source);
      if (trace === null || "reason" in trace) return false;
      const { leaving, to } = trace;
      if (leaving !== undefined)
        return leaving.environmentId === here && leaving.handoffId === source.handoffId;
      const threadId = yield* importedThreadId(crypto, source);
      return to !== undefined && sameThread(to, { environmentId: here, threadId });
    },
    Effect.orElseSucceed(() => false),
  );

  /** What the machine of a child says of it; null for one that never will. One that is off may. */
  const traceOfChild = Effect.fnUntraced(function* (as: ThreadId, child: FamilyThread) {
    const trace = yield* traceOf(as, child);
    if (trace === null || !("reason" in trace)) return trace;
    if (trace.reason !== "offline") return null;
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `${trace.machine} cannot be asked now whether the thread moved.`,
    });
  });

  const childGoesOn: FamilyLinks["Service"]["childGoesOn"] = Effect.fn("FamilyLinks.childGoesOn")(
    function* (parentThreadId, task, ended) {
      const child = childOf(task, here);
      if (child === null || child.environmentId === here) return false;
      // Its place is only a claim until the machine it was on can be asked.
      if (task.remoteChild?.claimedFrom !== undefined) return false;
      const trace = yield* traceOfChild(parentThreadId, child);
      const next = trace?.cut?.find(({ from }) => ended.includes(from));
      if (next === undefined) return false;
      const label = task.remoteChild?.label ?? "";
      yield* update(parentThreadId, {
        type: "child",
        from: child,
        to: { ...child, label },
        // The other tasks it has there keep the runs they name.
        runs: (yield* tasksOf(parentThreadId)).flatMap((other) => {
          const at = childOf(other, here);
          if (at === null || !sameThread(at, child)) return [];
          const runId = other.id === task.id ? next.to : other.remoteChild?.runId;
          return runId === undefined ? [] : [{ taskId: other.id, runId }];
        }),
      });
      return true;
    },
    Effect.mapError(unstored),
  );

  const childMoved: FamilyLinks["Service"]["childMoved"] = Effect.fn("FamilyLinks.childMoved")(
    function* (parentThreadId, task) {
      const child = childOf(task, here);
      if (child === null || child.environmentId === here) return false;
      const trace = yield* traceOfChild(parentThreadId, child);
      if (trace?.to === undefined) return false;
      const parent = { environmentId: here, threadId: parentThreadId };
      const change = { type: "child" as const, from: child, to: trace.to };
      const reply = yield* deliver(parentThreadId, parent, change);
      if (reply.state !== "moving") return reply.state === "applied";
      // Who follows the task looks again at once, and its new place cannot be asked yet.
      yield* Effect.sleep(LOOK_EVERY);
      return true;
    },
    Effect.mapError(unstored),
  );

  yield* forkParked(
    Effect.gen(function* () {
      // Moves whose end this server did not get to note before it stopped.
      const prepared = yield* sql<{ readonly moved_thread_id: ThreadId }>`
        SELECT DISTINCT moved_thread_id FROM t3_fork_family_updates WHERE state = 'prepared'`;
      yield* Effect.forEach(prepared, (row) => note(row.moved_thread_id), { discard: true });
      // And queues that were left, where nothing would ever send them.
      const left = yield* sql<{ readonly thread_id: ThreadId }>`
        SELECT DISTINCT run.thread_id FROM orchestration_v2_projection_runs AS run
        JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
        WHERE run.status = 'queued' AND json_valid(thread.payload_json)
          AND json_extract(thread.payload_json, '$.handoff.state') = 'departed'`;
      for (const { thread_id } of left) queues.add(thread_id);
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

  return FamilyLinks.of({
    pack,
    owed,
    followed,
    relayedTaskIds,
    left,
    stayed,
    receive,
    isLeaving,
    childGoesOn,
    childMoved,
    look,
    ask,
  });
});

export const layer = Layer.effect(FamilyLinks, make);
