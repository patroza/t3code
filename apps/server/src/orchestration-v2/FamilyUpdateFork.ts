/**
 * Fork: what changes in a thread's own records when its parent or a child of it moved to another
 * machine. The orchestrator runs it under the thread's lock, so no turn can start in between.
 */
import { type EnvironmentId, NodeId } from "@t3tools/contracts/baseSchemas";
import type { FamilyChange, FamilyThread } from "@t3tools/contracts/familyLinksFork";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  isLeadThread,
  isLedByTag,
  ledByTag,
  ledByTagOf,
  tagsWithoutCopies,
  wasLedByTag,
} from "@t3tools/shared/leadThreads";
import { isMovedTaskId } from "@t3tools/shared/movedThread";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionRecords, ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { getThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

type Family = Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "tags">;
type Event = Omit<OrchestrationV2DomainEvent, "id">;

const same = (left: FamilyThread, right: FamilyThread) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

/** The thread this one works for, wherever it is. */
export const parentOf = (thread: Family, here: EnvironmentId): FamilyThread | null => {
  const { parentThreadId, relationshipToParent } = thread.lineage;
  if (relationshipToParent === "subagent" && parentThreadId !== null)
    return { environmentId: here, threadId: parentThreadId };
  if (thread.delegatedFrom == null) return null;
  const { environmentId, threadId } = thread.delegatedFrom;
  return { environmentId, threadId };
};

/** Whether `parent` is this thread's. A lead's tag names it without its machine. */
export const isChildOf = (thread: Family, parent: FamilyThread, here: EnvironmentId): boolean => {
  const current = parentOf(thread, here);
  return current === null
    ? ledByTagOf(thread) === ledByTag(parent.threadId)
    : same(current, parent);
};

/** Where the thread of a task is. Null for work inside the provider, which has none. */
export const childOf = (
  task: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild" | "origin">,
  here: EnvironmentId,
): FamilyThread | null =>
  task.origin !== "app_owned"
    ? null
    : task.childThreadId !== null
      ? { environmentId: here, threadId: task.childThreadId }
      : task.remoteChild === undefined
        ? null
        : { environmentId: task.remoteChild.environmentId, threadId: task.remoteChild.threadId };

/** Whether this machine still has to ask if a child of these tasks really moved to that place. */
export const isUnconfirmed = (
  tasks: ReadonlyArray<Pick<OrchestrationV2Subagent, "remoteChild">>,
  at: FamilyThread,
): boolean =>
  tasks.some(({ remoteChild }) => remoteChild?.claimedFrom !== undefined && same(remoteChild, at));

const withoutFamily = <Thread extends OrchestrationV2AppThread>(thread: Thread): Thread => {
  const { delegatedFrom: _parent, ...rest } = thread;
  return {
    ...rest,
    // It names the task of the parent this thread had.
    ...(thread.forkedFrom?.type === "node" ? { forkedFrom: null } : {}),
    ...(thread.tags === undefined
      ? {}
      : { tags: tagsWithoutCopies(thread).filter((tag) => !isLedByTag(tag)) }),
    ...(isLeadThread(thread) ? {} : { leadSince: null }),
    lineage:
      thread.lineage.relationshipToParent === "subagent"
        ? { parentThreadId: null, relationshipToParent: null, rootThreadId: thread.id }
        : thread.lineage,
  } as unknown as Thread;
};

/** The copy a move left behind. It keeps the name of its lead, which an app may need as proof. */
const leftBehind = <Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  here: EnvironmentId,
): Thread => {
  const parent = parentOf(thread, here);
  const tag = ledByTagOf(thread) ?? (parent === null ? null : ledByTag(parent.threadId));
  const free = withoutFamily(thread);
  return tag === null ? free : { ...free, tags: [...(free.tags ?? []), wasLedByTag(tag)] };
};

type Parent = Extract<FamilyChange, { type: "parent" }>["to"];

/** The thread under `parent`, in the way it was under its parent before. */
const withParent = <Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  parent: Parent,
  taskId: OrchestrationV2Subagent["id"] | undefined,
  here: EnvironmentId,
): Thread => {
  const led = ledByTagOf(thread) !== null;
  const isTask = thread.lineage.relationshipToParent === "subagent" || !led;
  const wasNamed = parentOf(thread, here) !== null;
  const free = withoutFamily(thread);
  const { environmentId: at, threadId: parentId, title: parentTitle } = parent;
  const tagged = led
    ? {
        ...free,
        tags: [...(free.tags ?? []), ledByTag(parentId)],
        ...(free.leadPlace === undefined
          ? {}
          : {
              leadPlace: {
                ...free.leadPlace,
                lead: { environmentId: at, threadId: parentId, title: parentTitle },
              },
            }),
      }
    : free;
  // A lead under a lead has only the tag, or it would leave the list.
  if (!wasNamed) return tagged;
  // The lead tags of a subagent do not count, so one that is a lead itself does not become one.
  if (parent.environmentId === here && isTask && taskId !== undefined && !isLeadThread(thread))
    return {
      ...tagged,
      forkedFrom: { type: "node", nodeId: taskId },
      lineage: {
        parentThreadId: parent.threadId,
        relationshipToParent: "subagent",
        rootThreadId: parent.threadId,
      },
    };
  const { environmentId, threadId, title } = parent;
  return {
    ...tagged,
    ...(environmentId === here && taskId !== undefined
      ? { forkedFrom: { type: "node", nodeId: taskId } }
      : {}),
    delegatedFrom: { environmentId, threadId, title },
  };
};

type Reporting = Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "forkedFrom">;

/**
 * Whether this thread only names the parent whose task it has, as one that is a lead does: as a
 * subagent it would leave the list. Its parent can be on another machine if it moved before this.
 */
export const namesTaskParent = (thread: Reporting): boolean =>
  thread.lineage.relationshipToParent !== "subagent" &&
  thread.delegatedFrom != null &&
  thread.forkedFrom?.type === "node";

/** The thread as the reports to its parent see it: one with a task there reports like a subagent. */
export const asReporting = <Thread extends Reporting>(thread: Thread): Thread =>
  namesTaskParent(thread)
    ? {
        ...thread,
        lineage: {
          ...thread.lineage,
          parentThreadId: thread.delegatedFrom!.threadId,
          relationshipToParent: "subagent",
        },
      }
    : thread;

/** `asReporting`, for a thread whose parent may be on another machine: only one here hears of it. */
export const reportingHere = Effect.fn("FamilyUpdate.reportingHere")(function* <
  Thread extends Reporting,
>(projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">, thread: Thread) {
  if (!namesTaskParent(thread)) return thread;
  return yield* getThreadWithoutLinks(projections, thread.delegatedFrom!.threadId).pipe(
    Effect.as(asReporting(thread)),
    Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(thread) }),
  );
});

/**
 * Whether this message cannot begin a task of the parent. A thread that only names its parent is
 * the user's to talk to, so that parent hears of what it asked for itself and of nothing else.
 */
export const startsNoTaskOf = Effect.fn("FamilyUpdate.startsNoTaskOf")(function* (
  projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  thread: Reporting & Pick<OrchestrationV2AppThread, "id">,
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
  /** The turn whose question this message answers. */
  answeredRunId: OrchestrationV2Run["id"] | undefined,
) {
  if (!namesTaskParent(thread)) return false;
  const parentId = thread.delegatedFrom?.threadId;
  const continued = command.usageLimitContinuationOfRunId ?? answeredRunId;
  if (continued === undefined)
    return (
      command.createdBy !== "agent" ||
      command.linkedSender !== undefined ||
      command.senderThreadId !== parentId
    );
  // It goes on with a task if that turn was one. The first task's run has no name of it, so
  // what tells is that the parent got its result from that run.
  const { runs, contextTransfers } = yield* projections.getThreadRecords(
    thread.id,
    ["runs", "contextTransfers"],
    { runIds: [continued] },
  );
  return !(
    runs.some(({ id, delegatedTaskId }) => id === continued && delegatedTaskId !== undefined) ||
    contextTransfers.some(
      ({ type, targetThreadId, sourcePoint }) =>
        type === "subagent_result" &&
        targetThreadId === parentId &&
        sourcePoint.runId === continued,
    )
  );
});

/**
 * A message that waited in a thread before it moved. It names the task it had there, if any, and
 * begins no other. Undefined for every message sent here.
 */
export const CarriedMessage = Context.Reference<
  { readonly taskId: OrchestrationV2Subagent["id"] | undefined } | undefined
>("t3/orchestration-v2/FamilyUpdateFork/CarriedMessage", { defaultValue: () => undefined });

/** The events that give the run of a message that came along its task. Null: it did not come. */
export const carriedTask = (
  carried: typeof CarriedMessage.Service,
  pending: ReadonlyArray<OrchestrationV2DomainEvent>,
  { messageId }: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): ReadonlyArray<Event> | null => {
  if (carried === undefined) return null;
  const run = pending.findLast(
    (event) =>
      (event.type === "run.created" || event.type === "run.updated") &&
      event.payload.userMessageId === messageId,
  );
  if (carried.taskId === undefined || run === undefined) return [];
  return [
    {
      type: "run.updated",
      threadId: run.threadId,
      runId: run.runId,
      occurredAt: run.occurredAt,
      payload: { ...run.payload, delegatedTaskId: carried.taskId },
    } as Event,
  ];
};

type Records = Pick<ProjectionStoreV2Shape, "getThreadRecords">;
type TaskId = OrchestrationV2Subagent["id"];

/** The finished work a provider's wake reports, as its adapter knows it. */
export const WakeWork = Context.Reference<
  | {
      readonly runIds?: ReadonlyArray<OrchestrationV2Run["id"]>;
      readonly taskIds?: ReadonlyArray<string>;
    }
  | undefined
>("t3/orchestration-v2/FamilyUpdateFork/WakeWork", { defaultValue: () => undefined });

/**
 * The parent's task a turn belongs to. A turn for the result of the thread's own child has no name
 * of it, but says which turn began that child.
 */
export const taskOfTurn = Effect.fn("FamilyUpdate.taskOfTurn")(function* (
  projections: Records,
  threadId: OrchestrationV2AppThread["id"],
  runId: OrchestrationV2Run["id"],
) {
  const seen = new Set<string>();
  for (let at: OrchestrationV2Run["id"] | undefined = runId; at !== undefined && !seen.has(at);) {
    seen.add(at);
    const { runs, messages }: ProjectionRecords<"runs" | "messages"> =
      yield* projections.getThreadRecords(threadId, ["runs", "messages"], {
        runIds: [at],
        messageRoles: ["user"],
        messageRunIds: [at],
      });
    const run = runs.find(({ id }) => id === at);
    if (run?.delegatedTaskId !== undefined) return run.delegatedTaskId;
    at = messages.find(({ id }) => id === run?.userMessageId)?.delegatedCompletion?.parentRunId;
  }
  return undefined;
});

/** Whether a turn here names that task, which only one that waited in a thread before it moved does. */
export const hasTurnOf = Effect.fn("FamilyUpdate.hasTurnOf")(function* (
  projections: Records,
  thread: Pick<OrchestrationV2AppThread, "id" | "movedFrom">,
  taskId: TaskId,
) {
  if (thread.movedFrom === undefined) return false;
  const { runs } = yield* projections.getThreadRecords(thread.id, ["runs"]);
  return runs.some(({ delegatedTaskId }) => delegatedTaskId === taskId);
});

/** The turn that asks a question. After a restart only the question's node names it. */
export const askingTurn = Effect.fn("FamilyUpdate.askingTurn")(function* (
  projections: Records,
  threadId: OrchestrationV2AppThread["id"],
  { nodeId }: Pick<OrchestrationV2RuntimeRequest, "nodeId">,
) {
  const { nodes } = yield* projections.getThreadRecords(threadId, ["nodes"], { nodeIds: [nodeId] });
  return nodes.find(({ id }) => id === nodeId)?.runId ?? undefined;
});

/** Whether this question is part of that task. In a thread that only names its parent, it says so. */
export const asksForTask = Effect.fn("FamilyUpdate.asksForTask")(function* (
  projections: Records,
  thread: Reporting & Pick<OrchestrationV2AppThread, "id">,
  request: Pick<OrchestrationV2RuntimeRequest, "nodeId">,
  taskId: TaskId,
) {
  if (!namesTaskParent(thread)) return true;
  const turn = yield* askingTurn(projections, thread.id, request);
  return turn !== undefined && (yield* taskOfTurn(projections, thread.id, turn)) === taskId;
});

/**
 * The parent's task a wake goes on with: that of the turns which began the work it reports. None if
 * those are not known, or not all of one task. Null if they are known and have none.
 */
export const taskOfWake = Effect.fn("FamilyUpdate.taskOfWake")(function* (
  projections: Records,
  threadId: OrchestrationV2AppThread["id"],
  { notification }: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) {
  const work = yield* WakeWork;
  const source = notification?.source;
  const turns: Array<OrchestrationV2Run["id"] | null | undefined> = [...(work?.runIds ?? [])];
  const taskIds = work?.taskIds ?? [];
  if (taskIds.length > 0) {
    const { subagents, providerThreads } = yield* projections.getThreadRecords(threadId, [
      "subagents",
      "providerThreads",
    ]);
    const pending = providerThreads.flatMap((thread) => thread.pendingBackgroundTasks ?? []);
    for (const taskId of taskIds)
      turns.push(
        subagents.find(({ nativeTaskRef }) => nativeTaskRef?.nativeId === taskId)?.runId ??
          pending.find((task) => task.taskId === taskId)?.runId,
      );
  } else if (turns.length === 0) {
    if (notification?.sourceRunId !== undefined) turns.push(notification.sourceRunId);
    else if (source?.kind === "delegated_task") {
      const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"], {
        subagentIds: source.taskIds,
      });
      for (const taskId of source.taskIds)
        turns.push(subagents.find(({ id }) => id === taskId)?.runId);
    }
  }
  const tasks = new Set<TaskId | undefined>();
  for (const turn of turns)
    tasks.add(turn == null ? undefined : yield* taskOfTurn(projections, threadId, turn));
  if (tasks.size !== 1) return undefined;
  return [...tasks][0] ?? (turns.every((turn) => turn != null) ? null : undefined);
});

/**
 * The turn whose lost work a restart does again. In a thread that only names its parent, work of
 * several turns goes on with a task only if they all have it.
 */
export const ownerOfLostWork = (
  thread: Reporting | undefined,
  owners: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | undefined => {
  const [latest] = owners.toSorted((left, right) => right.ordinal - left.ordinal);
  if (latest === undefined || thread === undefined || !namesTaskParent(thread)) return latest;
  if (owners.every(({ delegatedTaskId }) => delegatedTaskId === latest.delegatedTaskId))
    return latest;
  const { delegatedTaskId: _task, ...run } = latest;
  return run;
};

/** Those a restart has to look at too, as the search for subagents leaves them out. */
export const reportingThreadRows = (sql: SqlClient.SqlClient) => sql`
  SELECT task.child_thread_id FROM orchestration_v2_projection_subagents AS task
  JOIN orchestration_v2_projection_threads AS child ON child.thread_id = task.child_thread_id
  WHERE task.child_thread_id IS NOT NULL
    AND task.status IN ('idle', 'pending', 'running', 'waiting')
    AND CASE WHEN json_valid(child.payload_json) THEN
      json_extract(child.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(child.payload_json, '$.delegatedFrom.threadId') = task.thread_id
      AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
      ELSE 0 END`;

/**
 * Whether the parent has the result of this task from before a move. The child's record that it
 * sent it stayed behind, so its next answer would replace it.
 */
export const hasMovedResult = (
  task: Pick<OrchestrationV2Subagent, "id" | "result">,
  child: Pick<OrchestrationV2AppThread, "movedFrom">,
): boolean => task.result !== null && (child.movedFrom !== undefined || isMovedTaskId(task.id));

/**
 * Whether this is the parent's record of a child here that it began before it moved to the child's
 * machine. Its old copy follows it to the end, while what the parent asks since is a task here.
 */
export const isFollowedElsewhere = (
  { remoteChild }: Pick<OrchestrationV2Subagent, "remoteChild">,
  child: Pick<OrchestrationV2AppThread, "id">,
): boolean => remoteChild?.relayed === true && remoteChild.threadId === child.id;

/**
 * Whether a child at work has to keep its parent for now, as the turn's result goes to whichever it
 * names. If that parent is on another machine it follows the turn by itself.
 */
export const keepsParent = (
  { from, to }: Pick<Extract<FamilyChange, { type: "parent" }>, "from" | "to">,
  here: EnvironmentId,
): boolean => from.environmentId === here || to.environmentId !== here;

/** A result for a moved thread that has had no turn at its new place, which a wake would need. */
export const waitsWithoutRun = (
  parent: Pick<OrchestrationV2AppThread, "movedFrom" | "archivedAt" | "deletedAt">,
  task: Pick<OrchestrationV2Subagent, "runId" | "completionDelivery">,
): boolean =>
  task.runId === null &&
  task.completionDelivery?.state === "pending" &&
  parent.movedFrom !== undefined &&
  parent.archivedAt === null &&
  parent.deletedAt === null;

/** The follow-up of a child whose moved parent has no run yet, recorded like a task that moved. */
export const runlessFollowup = ({
  command,
  child,
  run,
  original,
  now,
}: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
  readonly child: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run;
  readonly original: OrchestrationV2Subagent;
  readonly now: DateTime.Utc;
}): ReadonlyArray<Event> => {
  const id = NodeId.make(`node:family-followup:${command.commandId}`);
  return [
    {
      type: "run.updated",
      threadId: child.id,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, delegatedTaskId: id },
    },
    {
      type: "subagent.updated",
      threadId: original.threadId,
      nodeId: id,
      driver: original.driver,
      occurredAt: now,
      payload: {
        ...original,
        childThreadId: child.id,
        remoteChild: undefined,
        createdBy: command.createdBy,
        id,
        runId: null,
        parentNodeId: id,
        providerInstanceId: run.providerInstanceId,
        providerThreadId: run.providerThreadId,
        model: run.modelSelection.model,
        modelSelection: run.modelSelection,
        prompt: command.text,
        title: child.title,
        completionWake: "always",
        completionDelivery: { state: "pending", observedByRunId: null },
        status: run.status === "queued" ? "pending" : "running",
        progress: undefined,
        cancelledRunId: undefined,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    },
  ] as ReadonlyArray<Event>;
};

export interface FamilyRecords {
  readonly thread: OrchestrationV2AppThread;
  /** Runs that are at work or waiting. */
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

/** The events of a change, or why it has to wait. No events: nothing left to change. */
export const familyUpdate = (
  { thread, runs, subagents, turnItems }: FamilyRecords,
  change: FamilyChange,
  here: EnvironmentId,
  now: DateTime.Utc,
): ReadonlyArray<Event> | "working" => {
  const threadEvent = (payload: OrchestrationV2AppThread): Event =>
    ({
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: { ...payload, updatedAt: now },
    }) as Event;
  const taskEvents = (
    task: OrchestrationV2Subagent,
    next: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">,
  ): ReadonlyArray<Event> => {
    const { remoteChild: _before, ...rest } = task;
    const common = {
      threadId: thread.id,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
    };
    return [
      { ...common, type: "subagent.updated", payload: { ...rest, ...next, updatedAt: now } },
      ...turnItems.flatMap((item) => {
        if (item.type !== "subagent" || item.subagentId !== task.id) return [];
        const { remoteChild: _there, ...shown } = item;
        return [
          { ...common, type: "turn-item.updated", payload: { ...shown, ...next, updatedAt: now } },
        ];
      }),
    ] as ReadonlyArray<Event>;
  };

  switch (change.type) {
    case "detach":
      return parentOf(thread, here) === null && ledByTagOf(thread) === null
        ? []
        : [threadEvent(leftBehind(thread, here))];
    case "parent": {
      if (!isChildOf(thread, change.from, here)) return [];
      // What it is at work on belongs to the parent it had when it began.
      if (runs.length > 0 && keepsParent(change, here)) return "working";
      return [threadEvent(withParent(thread, change.to, change.taskId, here))];
    }
    case "child":
      return subagents.flatMap((task) => {
        const child = childOf(task, here);
        if (child === null || !same(child, change.from)) return [];
        const { environmentId, threadId, label } = change.to;
        // The old copy of this thread still follows an open one, wherever its child is.
        const relayed = task.remoteChild?.relayed === true && task.result === null;
        if (environmentId === here && !relayed)
          return taskEvents(task, { childThreadId: threadId, remoteChild: undefined });
        const {
          runId,
          waits: _waits,
          claimedFrom,
          ...before
        } = task.remoteChild ?? { runId: undefined, label: "" };
        const there =
          task.result === null
            ? change.runs?.find(({ taskId }) => taskId === task.id)?.runId
            : runId;
        const origin = claimedFrom ?? {
          ...child,
          label: before.label,
          ...(runId === undefined ? {} : { runId }),
        };
        return taskEvents(task, {
          childThreadId: null,
          remoteChild: {
            ...before,
            environmentId,
            threadId,
            label,
            // The run it named stayed behind. What waited there runs as a new one, which only the
            // new place can name. Without its name the thread's latest is the best guess.
            ...(there === undefined ? {} : { runId: there }),
            ...(change.unproven === true
              ? { claimedFrom: origin, waits: { reason: "unlinked" as const, machine: label } }
              : {}),
          },
        });
      });
    case "origin":
      return subagents.flatMap((task) => {
        const child = childOf(task, here);
        if (child === null || !same(child, change.child)) return [];
        const { claimedFrom, waits: _waits, ...remoteChild } = task.remoteChild ?? {};
        if (claimedFrom === undefined) return [];
        return taskEvents(task, {
          childThreadId: null,
          remoteChild: { ...remoteChild, ...(change.isTrue ? {} : claimedFrom) } as NonNullable<
            typeof task.remoteChild
          >,
        });
      });
    case "waits":
      return subagents.flatMap((task) => {
        const child = childOf(task, here);
        const said = child && change.waits.find((one) => same(one.child, child));
        if (!said || task.remoteChild === undefined) return [];
        const { waits, ...remoteChild } = task.remoteChild;
        // Who asks may know a machine it has no link to by its id only.
        const wait =
          said.wait?.machine === task.remoteChild.environmentId
            ? { ...said.wait, machine: task.remoteChild.label }
            : said.wait;
        if (wait?.reason === waits?.reason && wait?.machine === waits?.machine) return [];
        return taskEvents(task, {
          childThreadId: null,
          remoteChild: { ...remoteChild, ...(wait === null ? {} : { waits: wait }) },
        });
      });
  }
};
